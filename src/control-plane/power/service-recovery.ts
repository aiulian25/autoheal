import type { HostRow } from "../hosts/hosts-service.js";
import type { ContainerSnapshot } from "../../shared/protocol.js";

interface Snapshot {
  expected: string[] | null;
  checkedAt?: number;
  missing?: string[];
  recoveredAt?: number;
}
const containers = (host: HostRow): ContainerSnapshot[] => JSON.parse(host.containersJson);
// Whether the list of containers itself is not this moment's: it is dated from an earlier report, or Docker is gone.
// A report that left out something else to fit (what depends on what, its networks) says nothing against its
// containers, which are always sent whole or marked as not current.
const incomplete = (host: HostRow) => host.containersStaleSince != null || host.dockerLostAt != null;

export function beforeReboot(host: HostRow): string | null {
  if (!host.docker) return null;
  return JSON.stringify({
    expected: incomplete(host)
      ? null
      : containers(host)
          .filter((c) => c.state === "running")
          .map((c) => c.name),
  });
}

export function checkRecovery(raw: string, host: HostRow, now: number): Snapshot {
  const saved: Snapshot = JSON.parse(raw);
  if (saved.recoveredAt !== undefined) return saved;
  const { expected } = saved;
  const known =
    expected !== null && host.eventStreamConnected && !incomplete(host) && host.lastHeartbeatAt === host.healthAt;
  const ready = new Set(
    containers(host)
      .filter((c) => c.state === "running" && (c.health === "healthy" || c.health === "none"))
      .map((c) => c.name),
  );
  const missing = known ? expected.filter((name) => !ready.has(name)) : ["inventory unverified"];
  return {
    expected: saved.expected,
    checkedAt: saved.checkedAt ?? now,
    missing,
    ...(missing.length ? {} : { recoveredAt: now }),
  };
}

export function recoveryNotice(raw: string | null, now: number) {
  if (!raw) return null;
  const saved: Snapshot = JSON.parse(raw);
  if (saved.checkedAt === undefined || !saved.missing?.length) return null;
  const overdue = now - saved.checkedAt >= 120_000;
  return {
    overdue,
    message:
      "Boot confirmed. " +
      (overdue ? "Recovery incomplete" : "Checking services") +
      " — " +
      saved.missing.slice(0, 10).join(", "),
  };
}
