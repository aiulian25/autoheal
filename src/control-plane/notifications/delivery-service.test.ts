import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DELIVERY_ATTEMPT_LIMIT,
  DELIVERY_RETRY_MAXIMUM_MILLISECONDS,
  DELIVERY_EVENT_LIMIT,
  DELIVERY_PENDING_EVENTS_PER_HOST,
  DELIVERY_RETENTION_MILLISECONDS,
  notificationDueAt,
  type DeliveryContext,
  type DeliveryFailure,
  type DeliveryMessage,
  type NotificationRule,
} from "../../shared/notification-deliveries.js";
import { AuditLog } from "../audit/audit-log.js";
import { DatabaseHandle } from "../database/connection.js";
import { DeliveryService } from "./delivery-service.js";
import { notificationDeliveries, notificationEvents } from "./delivery-schema.js";
import { Notifier, type NotificationChannels } from "./notifier.js";
const NOW = Date.UTC(2026, 9, 27, 22, 30);
const channelsOf = (): NotificationChannels => ({
  gotify: { url: "https://gotify.test", token: "private-gotify-token" },
  ntfy: { url: "https://ntfy.test", topic: "private-topic", token: "private-ntfy-token" },
  webhook: null,
});
const context = (key = "logical-event"): DeliveryContext => ({
  key,
  kind: "incident_handled",
  resourceKind: "system",
  resourceId: null,
});
const message = (priority: DeliveryMessage["priority"] = "high", title = "Captured alert"): DeliveryMessage => ({
  title,
  body: "password=synthetic-provider-secret",
  priority,
  link: "https://autoheal.test",
  action: "Open incident",
  tag: "warning",
});
const actor = { userId: "admin", username: "admin", ip: "127.0.0.1", requestId: "r1" };
const ruleOf = (overrides: Partial<NotificationRule> = {}): NotificationRule => ({
  id: randomUUID(),
  hostId: null,
  priorities: ["urgent", "high", "medium", "low"],
  channels: ["gotify"],
  quietStartMinute: null,
  quietEndMinute: null,
  urgentOverride: true,
  escalateAfterMinutes: null,
  escalationChannels: [],
  ...overrides,
});

describe("durable notification delivery", () => {
  let directory: string, handle: DatabaseHandle, now: number, channels: NotificationChannels, service: DeliveryService;
  let audit: string[], sent: { channel: string; message: DeliveryMessage; persisted: boolean }[];
  const makeService = () =>
    new DeliveryService(
      handle,
      new AuditLog(
        handle,
        (line) => audit.push(line),
        () => now,
      ),
      () => channels,
      () => now,
    );
  const sender = (failure: "unreachable" | null) =>
    service.useSender(async (channel, given) => {
      const rows = handle.database.select().from(notificationDeliveries).all();
      sent.push({
        channel,
        message: given,
        persisted: rows.some((row) => row.channel === channel && row.status === "sending" && row.attempts > 0),
      });
      return failure;
    });
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "autoheal-delivery-"));
    handle = new DatabaseHandle(join(directory, "state.sqlite"));
    now = NOW;
    channels = channelsOf();
    audit = [];
    sent = [];
    service = makeService();
  });
  afterEach(() => {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  });
  it("reads the inbox in the same few statements however many alerts it holds, each with its own deliveries", () => {
    service.saveRules(actor, { rules: [ruleOf({ channels: ["ntfy", "gotify"] })] });
    const listed = () => {
      const prepared = vi.spyOn(handle.sqlite, "prepare");
      const inbox = service.list();
      const statements = prepared.mock.calls.length;
      prepared.mockRestore();
      return { inbox, statements };
    };
    service.enqueue(context("first"), message());
    const one = listed();
    for (let index = 1; index < 10; index++) service.enqueue(context(`alert-${index}`), message());
    const ten = listed();
    expect(ten.inbox.events).toHaveLength(10);
    for (const event of ten.inbox.events) {
      expect(event.deliveries.map((row) => row.channel)).toEqual(["gotify", "ntfy"]);
      expect(new Set(event.deliveries.map((row) => row.id)).size).toBe(2);
    }
    const ids = ten.inbox.events.flatMap((event) => event.deliveries.map((row) => row.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ten.statements).toBe(one.statements);
  });

  it("journals before external I/O and recovers one logical alert with bounded retry state across database reconstruction", async () => {
    sender("unreachable");
    const id = service.enqueue(context(), message());
    expect(service.enqueue(context(), message())).toBe(id);
    expect(sent).toHaveLength(0);
    await service.tick();
    expect(sent).toHaveLength(2);
    expect(sent.every(({ persisted }) => persisted)).toBe(true);
    expect(service.list().events[0]?.deliveries.every((row) => row.status === "queued" && row.attempts === 1)).toBe(
      true,
    );
    const dbText =
      JSON.stringify(handle.database.select().from(notificationEvents).all()) +
      JSON.stringify(handle.database.select().from(notificationDeliveries).all());
    expect(dbText).not.toContain("private-gotify-token");
    expect(dbText).not.toContain("private-ntfy-token");
    expect(dbText).not.toContain("synthetic-provider-secret");
    handle.close();
    handle = new DatabaseHandle(join(directory, "state.sqlite"));
    service = makeService();
    sender(null);
    now += 60_000;
    expect(service.enqueue(context(), message())).toBe(id);
    await service.tick();
    expect(service.list().events).toHaveLength(1);
    expect(service.list().events[0]?.deliveries.every((row) => row.status === "accepted" && row.attempts === 2)).toBe(
      true,
    );
    expect(service.health("gotify")).toMatchObject({ status: "healthy", lastSuccessAt: now });
    expect(JSON.stringify(service.list())).not.toContain("Captured alert");
    expect(JSON.stringify(service.list())).not.toContain("private-topic");
  });
  it("never grants extra attempts to interrupted final attempts or runner/process reconstruction", async () => {
    channels.ntfy = null;
    sender("unreachable");
    service.enqueue(context(), message());
    for (let attempt = 0; attempt < DELIVERY_ATTEMPT_LIMIT; attempt++) {
      await service.tick();
      now += 60 * 60_000;
    }
    expect(sent).toHaveLength(DELIVERY_ATTEMPT_LIMIT);
    const row = service.list().events[0]!.deliveries[0]!;
    expect(row).toMatchObject({ status: "failed", attempts: DELIVERY_ATTEMPT_LIMIT });
    handle.database
      .update(notificationDeliveries)
      .set({ status: "sending", nextAttemptAt: now })
      .where(eq(notificationDeliveries.id, row.id))
      .run();
    service = makeService();
    sender(null);
    await service.tick();
    expect(sent).toHaveLength(DELIVERY_ATTEMPT_LIMIT);
    expect(service.list().events[0]?.deliveries[0]?.status).toBe("failed");
  });
  // FIX-137: an opening that waits out quiet hours is not news once what it told of is over.
  describe("a warning that opens and clears while its opening still waits", () => {
    const QUIET_ENDS = Date.UTC(2026, 9, 28, 7);
    const quiet = () =>
      ruleOf({
        quietStartMinute: 22 * 60,
        quietEndMinute: 7 * 60,
        escalateAfterMinutes: 30,
        escalationChannels: ["ntfy"],
      });
    const taskOf = (priority: DeliveryMessage["priority"], updatedAt = NOW) => ({
      id: "11111111-1111-4111-8111-111111111111",
      number: 7,
      title: "Disk nearly full",
      description: "The data disk is at 91%.",
      priority,
      updatedAt,
    });
    const notifierOn = () =>
      new Notifier(
        () => channels,
        "https://autoheal.test",
        fetch,
        () => now,
        service,
      );
    const titlesSent = () => sent.map(({ message: each }) => each.title);
    const morning = async () => {
      now = QUIET_ENDS + 60_000;
      await service.tick();
      now += 60 * 60_000;
      await service.tick();
    };

    it("is never told, escalated or said to be over when it was a lesser one, through a restart, and is told when it opens again", async () => {
      service.saveRules(actor, { rules: [quiet()] });
      let notifier = notifierOn();
      sender(null);
      await notifier.taskOpened(taskOf("medium"), false);
      now += 30 * 60_000;
      await notifier.taskResolved(taskOf("medium"));

      handle.close();
      handle = new DatabaseHandle(join(directory, "state.sqlite"));
      service = makeService();
      notifier = notifierOn();
      sender(null);
      await morning();

      expect(titlesSent()).toEqual([]);
      const [event] = service.list().events;
      expect(event!.deliveries.map(({ status }) => status)).toEqual(["cancelled"]);

      // Open again in the day: told as any other.
      await notifier.taskOpened(taskOf("medium", now), true);
      await service.tick();
      expect(titlesSent()).toHaveLength(1);
      expect(titlesSent()[0]).toContain("Disk nearly full");
    });

    // FIX-264 (the owner's choice): a task that keeps coming back is told once a day, louder ones always.
    it("tells a task coming back once a day, its first opening and a rise in priority always", async () => {
      const notifier = notifierOn();
      sender(null);
      const kinds = () =>
        handle.database
          .select({ kind: notificationEvents.kind, priority: notificationEvents.priority })
          .from(notificationEvents)
          .all()
          .map(({ kind, priority }) => `${kind}:${priority}`);
      const comesBack = async (priority: DeliveryMessage["priority"], minutes: number) => {
        now += minutes * 60_000;
        await notifier.taskOpened(taskOf(priority, now), true);
      };

      await notifier.taskOpened(taskOf("medium", now), false);
      for (let time = 0; time < 20; time += 1) await comesBack("medium", 30);
      expect(kinds()).toEqual(["task_opened:medium", "task_reopened:medium"]);

      await comesBack("high", 10);
      await comesBack("high", 10);
      await comesBack("medium", 10);
      expect(kinds()).toEqual(["task_opened:medium", "task_reopened:medium", "task_reopened:high"]);

      // A day after the last one it was told of, it is told again; then quiet for that day.
      await comesBack("high", 24 * 60);
      await comesBack("high", 60);
      expect(kinds()).toHaveLength(4);
      expect(kinds().at(-1)).toBe("task_reopened:high");
    });

    it("has its opening called off though the queue has no room to say it is over", async () => {
      service.saveRules(actor, { rules: [quiet()] });
      const notifier = notifierOn();
      sender(null);
      await notifier.taskOpened(taskOf("high"), false);
      for (let index = 1; index < DELIVERY_EVENT_LIMIT; index++)
        service.enqueue(context(`filler-${index}`), message("low"));

      expect(handle.database.select().from(notificationEvents).all().length).toBe(DELIVERY_EVENT_LIMIT);
      // Said or refused for want of room, the ending calls the opening off either way.
      await notifier.taskResolved(taskOf("high", NOW + 1)).catch(() => undefined);

      const waiting = handle.database
        .select()
        .from(notificationDeliveries)
        .all()
        .filter(({ status }) => status === "queued" || status === "sending");
      const openings = service
        .list()
        .events.filter((event) => event.resourceId === taskOf("high").id && event.kind === "task_opened");
      expect(openings.flatMap((event) => event.deliveries).filter(({ status }) => status !== "cancelled")).toEqual([]);
      await morning();
      expect(titlesSent().filter((title) => title === "#7 Disk nearly full")).toEqual([]);
      expect(waiting.length).toBeGreaterThan(0);
    });

    it("still says a serious one is over, and tells nothing of its opening", async () => {
      service.saveRules(actor, { rules: [quiet()] });
      const notifier = notifierOn();
      sender(null);
      await notifier.taskOpened(taskOf("high"), false);
      now += 30 * 60_000;
      await notifier.taskResolved(taskOf("high", now));

      await morning();

      expect(titlesSent()).toHaveLength(1);
      expect(titlesSent()[0]).toContain("resolved: Disk nearly full");
    });
  });

  it("enforces UTC quiet hours, urgent override, one escalation and acknowledgement cancellation", async () => {
    sender(null);
    const quiet = ruleOf({
      quietStartMinute: 22 * 60,
      quietEndMinute: 7 * 60,
      urgentOverride: true,
      escalateAfterMinutes: 15,
      escalationChannels: ["ntfy"],
    });
    service.saveRules(actor, { rules: [quiet] });
    const high = service.enqueue(context("high"), message("high", "Quiet high"));
    expect(notificationDueAt(quiet, "high", now)).toBe(Date.UTC(2026, 9, 28, 7));
    await service.tick();
    expect(sent).toHaveLength(0);
    service.enqueue(context("urgent"), message("urgent", "Urgent override"));
    await service.tick();
    expect(sent.map(({ message }) => message.title)).toEqual(["Urgent override"]);
    now = Date.UTC(2026, 9, 28, 7);
    await service.tick();
    expect(sent.some(({ message }) => message.title === "Quiet high")).toBe(true);
    service.acknowledge(actor, high);
    now += 20 * 60_000;
    await service.tick();
    expect(service.list().events.find((event) => event.id === high)?.deliveries).toHaveLength(1);
    const unacknowledged = service.enqueue(context("escalate"), message("high", "Needs acknowledgement"));
    await service.tick();
    now += 15 * 60_000;
    await service.tick();
    await service.tick();
    expect(
      service
        .list()
        .events.find((event) => event.id === unacknowledged)
        ?.deliveries.map((row) => row.stage)
        .sort(),
    ).toEqual([0, 1]);
    expect(audit.some((line) => line.includes("notification.acknowledged"))).toBe(true);
    const disabledOverride = { ...quiet, urgentOverride: false };
    expect(notificationDueAt(disabledOverride, "urgent", NOW)).toBe(Date.UTC(2026, 9, 28, 7));
  });
  it("defers retry backoff that crosses into quiet hours without spending an attempt", async () => {
    channels.ntfy = null;
    now = Date.UTC(2026, 9, 27, 21, 59);
    sender("unreachable");
    service.saveRules(actor, { rules: [ruleOf({ quietStartMinute: 22 * 60, quietEndMinute: 7 * 60 })] });
    service.enqueue(context(), message());
    await service.tick();
    expect(sent).toHaveLength(1);
    expect(service.list().events[0]?.deliveries[0]?.nextAttemptAt).toBe(Date.UTC(2026, 9, 28, 7));
    now += 60_000;
    await service.tick();
    expect(sent).toHaveLength(1);
    expect(service.list().events[0]?.deliveries[0]?.attempts).toBe(1);
  });
  it("does not send queued payloads to changed credentials/endpoints until an explicit current-config retry", async () => {
    channels.ntfy = null;
    sender(null);
    service.enqueue(context(), message());
    channels.gotify = { url: "https://changed.test", token: "replacement-private-token" };
    await service.tick();
    expect(sent).toHaveLength(0);
    const row = service.list().events[0]!.deliveries[0]!;
    expect(row).toMatchObject({ status: "failed", failureCode: "configuration_changed" });
    service.retry(actor, row.id);
    await service.tick();
    expect(sent).toHaveLength(1);
    expect(service.list().events[0]!.deliveries[0]!.status).toBe("accepted");
    expect(JSON.stringify(service.list())).not.toContain("replacement-private-token");
    expect(audit.join("")).not.toContain("replacement-private-token");
  });
  describe("an alert whose escalation is still to come", () => {
    const escalatingRule = ruleOf({ channels: [], escalateAfterMinutes: 5, escalationChannels: ["ntfy"] });
    const sentTitles = () => sent.map(({ channel, message }) => [channel, message.title]);

    it("is kept when the store is full, one more refused, and escalated once at its time", async () => {
      sender(null);
      service.saveRules(actor, { rules: [escalatingRule] });
      // The oldest: nothing to send at first, its escalation five minutes away.
      const escalating = service.enqueue(context("escalating"), message("high", "Escalate me"));
      now += 1000;
      // Every other place taken by an alert still waiting to go out, a day from now.
      const { channelFingerprint } = await import("./delivery-service.js");
      const payload = JSON.stringify(message("high", "Waiting"));
      const waiting = Array.from({ length: DELIVERY_EVENT_LIMIT - 1 }, (_, index) => ({
        id: `waiting-${index}`,
        dedupeKey: `waiting-${index}`,
        kind: "incident_handled" as const,
        resourceKind: "system" as const,
        priority: "high" as const,
        messageJson: payload,
        createdAt: now,
      }));
      handle.database.insert(notificationEvents).values(waiting).run();
      handle.database
        .insert(notificationDeliveries)
        .values(
          waiting.map((event) => ({
            id: `delivery-${event.id}`,
            eventId: event.id,
            channel: "gotify" as const,
            status: "queued" as const,
            configFingerprint: channelFingerprint(channels.gotify!),
            nextAttemptAt: now + DELIVERY_RETENTION_MILLISECONDS / 2,
          })),
        )
        .run();
      const kept = () =>
        handle.database.select().from(notificationEvents).where(eq(notificationEvents.id, escalating)).get();

      // Full: one more is refused, and counted, rather than the escalation erased.
      expect(() => service.enqueue(context("one-more"), message())).toThrow("notification_queue_full");
      expect(kept()).toBeDefined();

      const escalateAt = kept()!.escalateAt!;
      now = escalateAt - 1;
      await service.tick();
      expect(sentTitles()).toEqual([]);
      now = escalateAt;
      await service.tick();
      await service.tick();
      expect(sentTitles()).toEqual([["ntfy", "Escalate me"]]);
    });

    it("escalates nothing once acknowledged before its time", async () => {
      sender(null);
      service.saveRules(actor, { rules: [escalatingRule] });
      const escalating = service.enqueue(context("escalating"), message("high", "Escalate me"));
      service.acknowledge(actor, escalating);
      now += 10 * 60_000;
      await service.tick();
      expect(sentTitles()).toEqual([]);
    });
  });

  it("bounds reconnect sending, retains pending intents at capacity and exposes overflow", async () => {
    channels.ntfy = null;
    sender(null);
    const payload = JSON.stringify(message());
    const events = Array.from({ length: DELIVERY_EVENT_LIMIT }, (_, index) => ({
      id: `event-${index}`,
      dedupeKey: `key-${index}`,
      kind: "incident_handled" as const,
      resourceKind: "system" as const,
      priority: "high" as const,
      messageJson: payload,
      createdAt: now,
    }));
    handle.database.insert(notificationEvents).values(events).run();
    const { channelFingerprint } = await import("./delivery-service.js");
    handle.database
      .insert(notificationDeliveries)
      .values(
        events.map((event) => ({
          id: `delivery-${event.id}`,
          eventId: event.id,
          channel: "gotify" as const,
          status: "queued" as const,
          configFingerprint: channelFingerprint(channels.gotify!),
          nextAttemptAt: now,
        })),
      )
      .run();
    expect(() => service.enqueue(context("overflow"), message())).toThrow("notification_queue_full");
    expect(service.rules()).toMatchObject({ overflowCount: 1, lastOverflowAt: now });
    expect(service.list().pendingCount).toBe(DELIVERY_EVENT_LIMIT);
    await service.tick();
    expect(sent).toHaveLength(4);
    service.enqueue(context("new-room"), message());
    expect(handle.database.select().from(notificationEvents).all()).toHaveLength(DELIVERY_EVENT_LIMIT);
    now += DELIVERY_RETENTION_MILLISECONDS + 1;
    await service.tick();
    expect(service.list().events).toHaveLength(0);
  });
  it("keeps room for another host's escalation however many alerts one host has waiting", async () => {
    channels.ntfy = null;
    const noisy = randomUUID();
    const quiet = randomUUID();
    const payload = JSON.stringify(message());
    // One host's alerts, all still waiting, fill all but one place.
    const events = Array.from({ length: DELIVERY_EVENT_LIMIT - 1 }, (_, index) => ({
      id: `event-${index}`,
      dedupeKey: `key-${index}`,
      kind: "incident_handled" as const,
      hostId: noisy,
      resourceKind: "system" as const,
      priority: "high" as const,
      messageJson: payload,
      createdAt: now,
    }));
    handle.database.insert(notificationEvents).values(events).run();
    const { channelFingerprint } = await import("./delivery-service.js");
    handle.database
      .insert(notificationDeliveries)
      .values(
        events.map((event) => ({
          id: `delivery-${event.id}`,
          eventId: event.id,
          channel: "gotify" as const,
          status: "queued" as const,
          configFingerprint: channelFingerprint(channels.gotify!),
          nextAttemptAt: now,
        })),
      )
      .run();
    const from = (hostId: string, key: string): DeliveryContext => ({ ...context(key), hostId });

    expect(() => service.enqueue(from(noisy, "one-more"), message())).toThrow("notification_queue_full");
    expect(service.enqueue(from(quiet, "escalated"), message("urgent", "Escalated"))).toEqual(expect.any(String));
  });

  it("counts against a host only its alerts still waiting, not those already sent", async () => {
    const host = randomUUID();
    const payload = JSON.stringify(message());
    const events = Array.from({ length: DELIVERY_PENDING_EVENTS_PER_HOST }, (_, index) => ({
      id: `sent-${index}`,
      dedupeKey: `sent-key-${index}`,
      kind: "incident_handled" as const,
      hostId: host,
      resourceKind: "system" as const,
      priority: "high" as const,
      messageJson: payload,
      createdAt: now,
    }));
    handle.database.insert(notificationEvents).values(events).run();
    handle.database
      .insert(notificationDeliveries)
      .values(
        events.map((event) => ({
          id: `delivery-${event.id}`,
          eventId: event.id,
          channel: "gotify" as const,
          status: "accepted" as const,
          acceptedAt: now,
        })),
      )
      .run();

    expect(service.enqueue({ ...context("next"), hostId: host }, message())).toEqual(expect.any(String));
  });

  it("counts against a host its sent alerts whose escalations are still to come", async () => {
    const host = randomUUID();
    const payload = JSON.stringify(message());
    const events = Array.from({ length: DELIVERY_PENDING_EVENTS_PER_HOST }, (_, index) => ({
      id: `escalating-${index}`,
      dedupeKey: `escalating-key-${index}`,
      kind: "incident_handled" as const,
      hostId: host,
      resourceKind: "system" as const,
      priority: "high" as const,
      messageJson: payload,
      createdAt: now,
      escalateAt: now + 5 * 60_000,
    }));
    handle.database.insert(notificationEvents).values(events).run();

    expect(() => service.enqueue({ ...context("next"), hostId: host }, message())).toThrow("notification_queue_full");
  });

  it("keeps an unrouted alert recoverable through explicit current-routing approval", async () => {
    channels = { gotify: null, ntfy: null, webhook: null };
    sender(null);
    const id = service.enqueue(context(), message());
    expect(service.list().events[0]?.deliveries).toHaveLength(0);
    expect(() => service.routeUnsent(actor, id)).toThrow("invalid_request");
    channels = { gotify: channelsOf().gotify, ntfy: null, webhook: null };
    service.routeUnsent(actor, id);
    expect(() => service.routeUnsent(actor, id)).toThrow("invalid_request");
    await service.tick();
    expect(service.list().events).toHaveLength(1);
    expect(service.list().events[0]?.id).toBe(id);
    expect(service.list().events[0]?.deliveries[0]?.status).toBe("accepted");
  });
  it("sends no alert cancelled while an earlier one of the same tick was on its way", async () => {
    let letGo = () => {};
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const titles: string[] = [];
    service.useSender(async (_channel, given) => {
      titles.push(given.title);
      if (titles.length === 1) await held;
      return null;
    });
    service.saveRules(actor, { rules: [ruleOf()] });
    const taskId = randomUUID();
    // The first due a moment earlier, so it goes out first.
    now = NOW - 1000;
    service.enqueue(
      { key: "first", kind: "task_opened", resourceKind: "task", resourceId: randomUUID() },
      message("high", "First"),
    );
    now = NOW;
    const obsolete = service.enqueue(
      { key: "second", kind: "task_opened", resourceKind: "task", resourceId: taskId },
      message("high", "Second"),
    );
    const sending = service.tick();
    await vi.waitFor(() => expect(titles).toEqual(["First"]));

    // Its task resolved meanwhile: the second's alert is cancelled.
    service.enqueue(
      { key: "second-resolved", kind: "task_resolved", resourceKind: "task", resourceId: taskId },
      message("medium", "Second resolved"),
    );
    letGo();
    await sending;

    expect(titles).toEqual(["First"]);
    expect(service.list().events.find((event) => event.id === obsolete)?.deliveries[0]?.status).toBe("cancelled");
  });

  it("sends an alert no more once its task resolved while it was on its way, through its retries and a restart", async () => {
    const titles: string[] = [];
    let fail = (_failure: DeliveryFailure) => {};
    const recording = async (_channel: string, given: DeliveryMessage): Promise<DeliveryFailure | null> => {
      titles.push(given.title);
      return null;
    };
    service.useSender(async (channel, given) => {
      if (titles.includes("Opened")) return recording(channel, given);
      titles.push(given.title);
      return new Promise((resolve) => {
        fail = resolve;
      });
    });
    service.saveRules(actor, { rules: [ruleOf()] });
    const taskId = randomUUID();
    const opened = service.enqueue(
      { key: "opened", kind: "task_opened", resourceKind: "task", resourceId: taskId },
      message("high", "Opened"),
    );
    const sending = service.tick();
    await vi.waitFor(() => expect(titles).toEqual(["Opened"]));

    // Its task resolves while it is on its way, and then that send fails for a moment.
    service.enqueue(
      { key: "resolved", kind: "task_resolved", resourceKind: "task", resourceId: taskId },
      message("medium", "Resolved"),
    );
    fail("unreachable");
    await sending;
    const deliveryOf = (id: string) => service.list().events.find((event) => event.id === id)?.deliveries[0];
    expect(deliveryOf(opened)).toMatchObject({ status: "cancelled" });
    for (let round = 0; round <= DELIVERY_ATTEMPT_LIMIT; round += 1) {
      now += DELIVERY_RETRY_MAXIMUM_MILLISECONDS;
      await service.tick();
    }
    handle.close();
    handle = new DatabaseHandle(join(directory, "state.sqlite"));
    service = makeService();
    service.useSender(recording);
    now += DELIVERY_RETRY_MAXIMUM_MILLISECONDS;
    await service.tick();

    expect(titles).toEqual(["Opened", "Resolved"]);
    expect(deliveryOf(opened)).toMatchObject({ status: "cancelled" });

    // Opened again later, it is told again.
    service.enqueue(
      { key: "reopened", kind: "task_opened", resourceKind: "task", resourceId: taskId },
      message("high", "Opened again"),
    );
    await service.tick();
    expect(titles).toEqual(["Opened", "Resolved", "Opened again"]);
  });

  it("keeps a send that was accepted on its way as accepted, though its task resolved meanwhile", async () => {
    let accept = () => {};
    service.useSender(
      async () =>
        new Promise<null>((resolve) => {
          accept = () => resolve(null);
        }),
    );
    service.saveRules(actor, { rules: [ruleOf()] });
    const taskId = randomUUID();
    const opened = service.enqueue(
      { key: "opened", kind: "task_opened", resourceKind: "task", resourceId: taskId },
      message("high", "Opened"),
    );
    const sending = service.tick();
    await vi.waitFor(() =>
      expect(handle.database.select().from(notificationDeliveries).all()[0]?.status).toBe("sending"),
    );
    service.enqueue(
      { key: "resolved", kind: "task_resolved", resourceKind: "task", resourceId: taskId },
      message("medium", "Resolved"),
    );
    accept();
    await sending;
    expect(service.list().events.find((event) => event.id === opened)?.deliveries[0]?.status).toBe("accepted");
  });

  it("cancels obsolete queued alerts and escalations when captured resolution arrives at the same timestamp", async () => {
    sender(null);
    service.saveRules(actor, { rules: [ruleOf({ escalateAfterMinutes: 5, escalationChannels: ["ntfy"] })] });
    const taskId = randomUUID();
    const opened = service.enqueue(
      { key: "opened", kind: "task_opened", resourceKind: "task", resourceId: taskId },
      message(),
    );
    const resolved = service.enqueue(
      { key: "resolved", kind: "task_resolved", resourceKind: "task", resourceId: taskId },
      message("medium", "Resolved"),
    );
    await service.tick();
    now += 10 * 60_000;
    await service.tick();
    expect(service.list().events.find((event) => event.id === opened)?.deliveries[0]?.status).toBe("cancelled");
    expect(service.list().events.find((event) => event.id === resolved)?.deliveries).toHaveLength(1);
    expect(sent.map(({ message }) => message.title)).toEqual(["Resolved"]);
  });
});
