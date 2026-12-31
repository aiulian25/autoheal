import type { AssigneeChoice, ContainerUsageView, ResourceAdviceView } from "../../shared/api.js";
import {
  DETECTOR_KEYS,
  DETECTOR_KEY_SEPARATOR,
  HOST_STATUS_ACTIVE,
  RESOURCE_ADVICE,
  RESOURCE_ADVICE_TEXT,
  TASK_PRIORITY,
  TASK_RESOURCE,
  TASK_SOURCE,
  TRIGGER_OOM,
} from "../../shared/constants.js";
import type { DatabaseHandle } from "../database/connection.js";
import type { MetricsStore } from "../inventory/metrics-store.js";
import type { DetectedProblem, Detection } from "./detectors.js";

// A container's five-minute memory means within the window, maintenance left out.
const MEMORY_MEANS = `
SELECT metric_rollups.memory AS memory FROM metric_rollups
JOIN metric_series ON metric_series.id = metric_rollups.series_id
WHERE metric_series.host_id = @hostId AND metric_series.container_name = @containerName
  AND metric_rollups.excluded = 0 AND metric_rollups.memory IS NOT NULL AND metric_rollups.at >= @since`;

// How often each container of an active host ran out of memory within the window.
const OOM_KILLS = `
SELECT incidents.host_id AS hostId, hosts.label AS hostLabel, incidents.container_name AS containerName,
  count(*) AS kills
FROM incidents JOIN hosts ON hosts.id = incidents.host_id
WHERE incidents.trigger_event = @oom AND incidents.detected_at >= @since AND hosts.status = @active
GROUP BY incidents.host_id, incidents.container_name`;

const ACTIVE_HOSTS = "SELECT id, label FROM hosts WHERE status = @active";

interface Kills {
  hostId: string;
  hostLabel: string;
  containerName: string;
  kills: number;
}

const oomLoopKey = (hostId: string, containerName: string) =>
  [DETECTOR_KEYS.oomLoop, hostId, containerName].join(DETECTOR_KEY_SEPARATOR);
const OOM_LOOP_PREFIX = `${DETECTOR_KEYS.oomLoop}${DETECTOR_KEY_SEPARATOR}`;
const cpuLimitKey = (hostId: string, containerName: string) =>
  [DETECTOR_KEYS.cpuLimit, hostId, containerName].join(DETECTOR_KEY_SEPARATOR);
const CPU_LIMIT_PREFIX = `${DETECTOR_KEYS.cpuLimit}${DETECTOR_KEY_SEPARATOR}`;
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

/**
 * Whether a CPU limit held a container back through the window, from its live readings: its limit, how much of the
 * time it was throttled, and a limit to try. A throttled container shows only what its limit let it use, never what
 * it wanted, so the suggestion is a step up from the limit, not a measurement.
 */
export function throttleAdvice(points: readonly ContainerUsageView[], now: number): ResourceAdviceView["cpu"] {
  const { percent, headroom, roundingCores } = RESOURCE_ADVICE.throttle;
  const recent = inThrottleWindow(points, now);
  const limitCores = recent.at(-1)?.cpuLimitCores ?? null;
  if (!coversThrottleWindow(points, now) || limitCores === null) return null;
  const throttled = recent.flatMap((point) => (point.cpuLimitCores === null ? [] : [point.throttledPercent ?? 0]));
  if (throttled.length < recent.length) return null;
  const throttledPercent = Math.round(mean(throttled));
  if (throttledPercent < percent) return null;
  const suggestedCores = Math.ceil((limitCores * headroom) / roundingCores) * roundingCores;
  return { limitCores, throttledPercent, suggestedCores };
}

const inThrottleWindow = (points: readonly ContainerUsageView[], now: number) =>
  points.filter((point) => point.at >= now - RESOURCE_ADVICE.throttle.windowMilliseconds && point.at <= now);

/** Whether a container's readings reach back far enough into the window to say whether its CPU limit held it back. */
export function coversThrottleWindow(points: readonly ContainerUsageView[], now: number): boolean {
  const { windowMilliseconds, coverage } = RESOURCE_ADVICE.throttle;
  const [first] = inThrottleWindow(points, now);
  return first !== undefined && first.at <= now - coverage * windowMilliseconds;
}

/** A limit with room above what the container used: the p99 of its five-minute means, with headroom, rounded up. */
export function memoryAdvice(means: readonly number[]): ResourceAdviceView["memory"] {
  if (means.length < RESOURCE_ADVICE.minimumBuckets) {
    return null;
  }
  const sorted = [...means].sort((first, second) => first - second);
  const percentileBytes = sorted[Math.ceil(RESOURCE_ADVICE.percentile * sorted.length) - 1]!;
  const rounding = RESOURCE_ADVICE.roundingBytes;
  const suggestedBytes = Math.ceil((percentileBytes * RESOURCE_ADVICE.headroom) / rounding) * rounding;
  return { percentileBytes, suggestedBytes, buckets: sorted.length };
}

/**
 * What a container's readings suggest for its limits, and a task for a person when it keeps running out of memory or
 * its CPU limit holds it back. It only advises: a limit is set where the container is defined.
 */
export class ResourceAdvisor {
  private readonly clock: () => number;

  constructor(
    private readonly dependencies: {
      databaseHandle: DatabaseHandle;
      metricsStore: Pick<MetricsStore, "latestContainers" | "containerHistory" | "standsForNow">;
      owner: () => AssigneeChoice | null;
      clock?: () => number;
    },
  ) {
    this.clock = dependencies.clock ?? Date.now;
  }

  advice(hostId: string, containerName: string): ResourceAdviceView {
    const since = this.clock() - RESOURCE_ADVICE.windowMilliseconds;
    const means = this.dependencies.databaseHandle.sqlite
      .prepare(MEMORY_MEANS)
      .all({ hostId, containerName, since }) as { memory: number }[];
    const usage = this.dependencies.metricsStore.latestContainers(hostId).get(containerName);
    const kills = this.kills().find((row) => row.hostId === hostId && row.containerName === containerName);
    return {
      memory: memoryAdvice(means.map((row) => row.memory)),
      ...(usage === undefined ? {} : { limitBytes: usage.memoryLimitBytes }),
      oomKills: kills?.kills ?? 0,
      cpu: this.throttled(hostId, containerName),
    };
  }

  private throttled(hostId: string, containerName: string) {
    return throttleAdvice(this.dependencies.metricsStore.containerHistory(hostId, containerName), this.clock());
  }

  // A low task for each running container its CPU limit holds back: only those in a host's latest readings, so one
  // that is gone has none.
  private heldBack(owner: AssigneeChoice | null): DetectedProblem[] {
    const { databaseHandle, metricsStore } = this.dependencies;
    const hosts = databaseHandle.sqlite.prepare(ACTIVE_HOSTS).all({ active: HOST_STATUS_ACTIVE }) as {
      id: string;
      label: string;
    }[];
    return hosts.flatMap((host) =>
      [...metricsStore.latestContainers(host.id).keys()].flatMap((name): DetectedProblem[] => {
        const cpu = this.throttled(host.id, name);
        if (cpu === null) return [];
        const advice = RESOURCE_ADVICE_TEXT.throttled(cpu.limitCores, cpu.throttledPercent, cpu.suggestedCores);
        return [
          {
            key: cpuLimitKey(host.id, name),
            title: RESOURCE_ADVICE_TEXT.throttledTitle(name, host.label),
            description: RESOURCE_ADVICE_TEXT.throttledDetails(advice),
            source: TASK_SOURCE.detector,
            priority: TASK_PRIORITY.low,
            hostId: host.id,
            resource: { kind: TASK_RESOURCE.container, id: name, label: name },
            labels: [],
            assignee: owner,
            // The window is the wait: it was held back all through it.
            graceMilliseconds: 0,
          },
        ];
      }),
    );
  }

  /**
   * Judged only on readings that stand for now: fresh ones without the container, which is gone or not running, or
   * ones reaching back far enough to say its limit no longer holds it back. A gap in them, short or long, says neither:
   * its task waits.
   */
  private judgesCpuLimit(key: string): boolean {
    if (!key.startsWith(CPU_LIMIT_PREFIX)) return false;
    const [, hostId = "", containerName = ""] = key.split(DETECTOR_KEY_SEPARATOR);
    const { metricsStore } = this.dependencies;
    if (!metricsStore.standsForNow(hostId)) return false;
    if (!metricsStore.latestContainers(hostId).has(containerName)) return true;
    return coversThrottleWindow(metricsStore.containerHistory(hostId, containerName), this.clock());
  }

  /**
   * A task for each container that ran out of memory three times within the window, and for each its CPU limit holds
   * back; each closes once that is no longer so.
   */
  detect(): Detection {
    const owner = this.dependencies.owner();
    const problems = this.kills()
      .filter((row) => row.kills >= RESOURCE_ADVICE.oomKills)
      .map((row): DetectedProblem => {
        const advice = RESOURCE_ADVICE_TEXT.advice(this.advice(row.hostId, row.containerName).memory);
        return {
          key: oomLoopKey(row.hostId, row.containerName),
          title: RESOURCE_ADVICE_TEXT.taskTitle(row.containerName, row.kills, row.hostLabel),
          description: RESOURCE_ADVICE_TEXT.taskDetails(advice),
          source: TASK_SOURCE.detector,
          priority: TASK_PRIORITY.high,
          hostId: row.hostId,
          resource: { kind: TASK_RESOURCE.container, id: row.containerName, label: row.containerName },
          labels: [],
          assignee: owner,
          graceMilliseconds: 0,
        };
      });
    return {
      problems: [...problems, ...this.heldBack(owner)],
      judges: (key) => key.startsWith(OOM_LOOP_PREFIX) || this.judgesCpuLimit(key),
    };
  }

  private kills(): Kills[] {
    return this.dependencies.databaseHandle.sqlite.prepare(OOM_KILLS).all({
      oom: TRIGGER_OOM,
      since: this.clock() - RESOURCE_ADVICE.windowMilliseconds,
      active: HOST_STATUS_ACTIVE,
    }) as Kills[];
  }
}
