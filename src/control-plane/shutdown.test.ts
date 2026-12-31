import { describe, expect, it } from "vitest";
import { startTestControlPlane } from "../../test/support/control-plane.js";
import { BACKUP_ORIGIN } from "../shared/constants.js";
it("keeps SQLite open through a real asynchronous encrypted backup and closes it last", async () => {
  const plane = await startTestControlPlane();
  const handle = plane.services.databaseHandle;
  const events: string[] = [];
  try {
    const backup = plane.services.backupService.create(BACKUP_ORIGIN.scheduled, null).then((result) => {
      expect(result.integrityCheck).toBe("ok");
      events.push("backup completed");
    });
    const shutdown = handle.restore.shutdown().then(() => {
      events.push("drained");
      handle.close();
    });
    expect(events).toEqual([]);
    expect((await plane.client().get("/api/session")).statusCode).toBe(503);
    await backup;
    await shutdown;
    expect(events).toEqual(["backup completed", "drained"]);
    expect(() => handle.sqlite).toThrow("restore_maintenance");
  } finally {
    await plane.app.close();
    await plane.runnerApp.close();
  }
});

describe("shutting down while an online restore holds the database", () => {
  // A restore under way, held until let go, ending well or badly.
  const held = (plane: Awaited<ReturnType<typeof startTestControlPlane>>, failure: Error | null) => {
    const { restore } = plane.services.databaseHandle;
    let letGo = () => {};
    const waiting = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const restoring = restore.exclusive(async () => {
      await waiting;
      if (failure !== null) throw failure;
      return "restored";
    });
    const outcome = restoring.then(
      (value) => value,
      (error: Error) => error.message,
    );
    return { letGo, outcome };
  };

  it.each([
    ["finishes", null, "restored"],
    ["fails", new Error("the swap failed"), "the swap failed"],
  ])("waits until the restore %s, then stops the services and closes SQLite last", async (_how, failure, ending) => {
    const plane = await startTestControlPlane();
    const handle = plane.services.databaseHandle;
    const events: string[] = [];
    try {
      const { letGo, outcome } = held(plane, failure);
      void outcome.then(() => events.push("restore over"));
      // While it holds the database, the first service a shutdown stops refuses the call: stopping must wait.
      expect(() => plane.services.probes.stop()).toThrow("restore_maintenance");

      const shutdown = (async () => {
        await handle.restore.endRestores();
        events.push("services stopping");
        plane.services.probes.stop();
        plane.services.networkWatch.stopLogReceiver();
        await handle.restore.shutdown();
        events.push("drained");
        handle.close();
      })();
      await new Promise((resolve) => setImmediate(resolve));
      expect(events).toEqual([]);
      letGo();

      await shutdown;
      expect(await outcome).toBe(ending);
      expect(events).toEqual(["restore over", "services stopping", "drained"]);
      expect(() => handle.sqlite).toThrow("restore_maintenance");
    } finally {
      await plane.app.close();
      await plane.runnerApp.close();
    }
  });

  it("lets no restore begin once shutting down has started", async () => {
    const plane = await startTestControlPlane();
    const handle = plane.services.databaseHandle;
    try {
      await handle.restore.endRestores();

      await expect(handle.restore.exclusive(async () => "restored")).rejects.toThrow("restore_busy");
      // The services still answer, to be stopped in their turn.
      expect(() => plane.services.probes.stop()).not.toThrow();
    } finally {
      await plane.app.close();
      await plane.runnerApp.close();
    }
  });

  it("drains and closes after a restore that failed, where shutdown is reached with it still under way", async () => {
    const plane = await startTestControlPlane();
    const handle = plane.services.databaseHandle;
    try {
      const { letGo, outcome } = held(plane, new Error("the swap failed"));
      const shutdown = handle.restore.shutdown();
      letGo();

      await expect(shutdown).resolves.toBeUndefined();
      expect(await outcome).toBe("the swap failed");
      handle.close();
      expect(() => handle.sqlite).toThrow("restore_maintenance");
    } finally {
      await plane.app.close();
      await plane.runnerApp.close();
    }
  });
});
