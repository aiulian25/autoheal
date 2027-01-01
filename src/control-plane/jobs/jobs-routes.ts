import { stackJobSchema } from "../../shared/stacks.js";
import type { StackDriftService } from "../inventory/stack-drift-service.js";
import { newVolumeSchema, volumeRemovalSchema } from "../../shared/volumes.js";
import { networkRemovalSchema, newNetworkSchema } from "../../shared/networks.js";
import type { TopologyService } from "../inventory/topology-service.js";
import { DomainError } from "../domain-error.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { API_ERRORS, API_ROUTES, JOB_IDS_SEPARATOR, JOB_QUERY } from "../../shared/api.js";
import {
  JOB_IDS_PER_ASK,
  COMPOSE_PROJECT_PATTERN,
  DIGEST_PATTERN,
  HOST_PACKAGE_ACTIONS,
  HOST_PACKAGE_LIMIT,
  JOB_ACTION,
  JOB_ACTIONS,
  REPORT_LIMITS,
  WHOLE_HOST_ACTIONS,
  isHostPackageAction,
  type JobAction,
} from "../../shared/constants.js";
import { packageNameSchema } from "../../shared/protocol.js";
import type { HostPackagesService } from "../host-packages/host-packages-service.js";
import { parseBody } from "../http/errors.js";
import { actorOf } from "../http/request-context.js";
import type { JobsService } from "./jobs-service.js";
import type { StackRestartsService } from "./stack-restarts-service.js";
import type { UpdateRunsService } from "./update-runs-service.js";

const hostParameters = z.object({ hostId: z.uuid() });
const containerParameters = hostParameters.extend({
  containerName: z.string().min(1).max(REPORT_LIMITS.nameCharacters),
});
const stackParameters = hostParameters.extend({
  stack: z.string().max(REPORT_LIMITS.nameCharacters).regex(COMPOSE_PROJECT_PATTERN),
});
// What carries details of its own is asked for elsewhere, with them: an edit with its settings, a backup or a restore
// with what it covers, a tag change only by handing a newer version to the agent.
const CARRIES_DETAILS: ReadonlySet<JobAction> = new Set([
  JOB_ACTION.edit,
  JOB_ACTION.backupContainer,
  JOB_ACTION.restoreContainer,
  JOB_ACTION.changeTag,
]);
const containerActionBody = z.object({
  action: z.enum(
    JOB_ACTIONS.filter(
      (action) => !WHOLE_HOST_ACTIONS.has(action) && !isHostPackageAction(action) && !CARRIES_DETAILS.has(action),
    ),
  ),
  taskId: z.uuid().optional(),
  previewId: z.uuid().optional(),
});
const STACK_JOB_ACTIONS = [
  JOB_ACTION.stackUp,
  JOB_ACTION.stackRebuild,
  JOB_ACTION.stackStop,
  JOB_ACTION.stackStart,
  JOB_ACTION.stackRemove,
] as const;
const hostActionBody = z.union([
  z.object({ action: z.literal(JOB_ACTION.checkUpdates) }),
  // No image: a runner only ever moves to the release its control plane runs.
  z.object({ action: z.literal(JOB_ACTION.updateRunner) }),
  z.object({
    action: z.literal(JOB_ACTION.removeImages),
    images: z.array(z.string().regex(DIGEST_PATTERN)).min(1).max(REPORT_LIMITS.unusedImages),
  }),
  z.object({ action: z.literal(JOB_ACTION.createNetwork), network: newNetworkSchema }),
  z.object({ action: z.literal(JOB_ACTION.removeNetworks), removal: networkRemovalSchema }),
  z.object({ action: z.enum(STACK_JOB_ACTIONS), stack: stackJobSchema }),
  z.object({ action: z.literal(JOB_ACTION.createVolume), volume: newVolumeSchema }),
  z.object({ action: z.literal(JOB_ACTION.removeVolumes), volumeRemoval: volumeRemovalSchema }),
  // As a reminder's button asks for it: only while the host says it needs one. A person's own reboot leaves this out.
  z.object({ action: z.literal(JOB_ACTION.reboot), onlyIfNeeded: z.literal(true) }),
  // A person's own reboot, asked for again once told that the host's packages are half-installed.
  z.object({ action: z.literal(JOB_ACTION.reboot), despiteHalfInstalled: z.literal(true) }),
  z.object({
    action: z.enum(HOST_PACKAGE_ACTIONS),
    packages: z.array(packageNameSchema).max(HOST_PACKAGE_LIMIT).default([]),
  }),
]);
const updateRunBody = z.object({
  previews: z.record(z.string().min(1).max(REPORT_LIMITS.nameCharacters), z.uuid()).optional(),
  names: z.array(z.string().min(1).max(REPORT_LIMITS.nameCharacters)).min(1).max(REPORT_LIMITS.containers),
});
const jobParameters = z.object({ jobId: z.uuid() });
const jobsQuery = z.object({
  [JOB_QUERY.hostId]: z.uuid(),
  [JOB_QUERY.containerName]: z.string().min(1).max(REPORT_LIMITS.nameCharacters).optional(),
  [JOB_QUERY.ids]: z
    .string()
    .transform((ids) => ids.split(JOB_IDS_SEPARATOR))
    .pipe(z.array(z.uuid()).min(1).max(JOB_IDS_PER_ASK))
    .optional(),
});

export function registerJobsRoutes(
  app: FastifyInstance,
  jobsService: JobsService,
  hostPackages: HostPackagesService,
  updateRuns: UpdateRunsService,
  stackRestarts: StackRestartsService,
  stackDrift: StackDriftService,
  topology?: Pick<TopologyService, "consume" | "consumeImpact">,
) {
  app.post(API_ROUTES.containerActions, async (request) => {
    const { hostId, containerName } = parseBody(containerParameters, request.params);
    const { action, taskId, previewId } = parseBody(containerActionBody, request.body);
    if (previewId && !topology) throw new DomainError(API_ERRORS.topologyUnavailable);
    const fingerprint = previewId
      ? topology!.consume(request.authSession!.tokenHash, hostId, containerName, action, previewId)
      : undefined;
    return jobsService.request(
      { kind: "user", actor: actorOf(request) },
      hostId,
      containerName,
      action,
      taskId ?? null,
      fingerprint ? { expectedResourcesFingerprint: fingerprint } : {},
    );
  });

  // About the host as a whole: its images, or its own packages. There is no one container to name.
  app.post(API_ROUTES.hostActions, async (request) => {
    const { hostId } = parseBody(hostParameters, request.params);
    const body = parseBody(hostActionBody, request.body);
    const author = { kind: "user", actor: actorOf(request) } as const;
    if ("onlyIfNeeded" in body) {
      return hostPackages.requestNeededReboot(author, hostId);
    }
    if ("despiteHalfInstalled" in body) {
      return hostPackages.requestRebootDespiteHalfInstalled(author, hostId);
    }
    if ("packages" in body) {
      return hostPackages.request(author, hostId, body.action, body.packages);
    }
    if ("images" in body) {
      return jobsService.request(author, hostId, "", body.action, null, { images: body.images });
    }
    if ("network" in body) {
      return jobsService.request(author, hostId, "", body.action, null, { network: body.network });
    }
    if ("stack" in body) {
      return jobsService.request(author, hostId, "", body.action, null, { stack: body.stack });
    }
    if ("volume" in body) {
      return jobsService.request(author, hostId, "", body.action, null, { volume: body.volume });
    }
    if ("volumeRemoval" in body) {
      return jobsService.request(author, hostId, "", body.action, null, { volumeRemoval: body.volumeRemoval });
    }
    if ("removal" in body) {
      return jobsService.request(author, hostId, "", body.action, null, { removal: body.removal });
    }
    return jobsService.request(author, hostId, "", body.action, null);
  });

  // Several containers' new images, one at a time; and the host's latest such run, going or ended.
  app.post(API_ROUTES.containerUpdates, async (request) => {
    const { hostId } = parseBody(hostParameters, request.params);
    const { names, previews } = parseBody(updateRunBody, request.body);
    if (
      previews &&
      (!topology || Object.keys(previews).length !== new Set(names).size || names.some((name) => !previews[name]))
    )
      throw new DomainError(API_ERRORS.topologyPreviewExpired);
    const reviews = previews
      ? Object.fromEntries(
          [...new Set(names)].map((name) => {
            const { answer } = topology!.consumeImpact(
              request.authSession!.tokenHash,
              hostId,
              name,
              JOB_ACTION.update,
              previews[name]!,
            );
            const containerId = answer.rolloutSafety?.sourceContainerId;
            const members = answer.members.map((member) => member.name);
            return [name, { fingerprint: answer.fingerprint, members, ...(containerId ? { containerId } : {}) }];
          }),
        )
      : undefined;
    return updateRuns.start(actorOf(request), hostId, names, reviews);
  });

  app.get(API_ROUTES.containerUpdates, async (request) =>
    updateRuns.latest(parseBody(hostParameters, request.params).hostId),
  );

  app.post(API_ROUTES.stackRestart, async (request) => {
    const { hostId, stack } = parseBody(stackParameters, request.params);
    return stackRestarts.start(actorOf(request), hostId, stack);
  });

  app.get(API_ROUTES.stackDrift, async (request) =>
    stackDrift.ofHost(parseBody(hostParameters, request.params).hostId),
  );

  app.get(API_ROUTES.stackRestarts, async (request) =>
    stackRestarts.latest(parseBody(hostParameters, request.params).hostId),
  );

  app.get(API_ROUTES.jobs, async (request) => {
    const query = parseBody(jobsQuery, request.query);
    const ids = query[JOB_QUERY.ids];
    if (ids !== undefined) return jobsService.byIds(query[JOB_QUERY.hostId], ids);
    return jobsService.list(query[JOB_QUERY.hostId], query[JOB_QUERY.containerName]);
  });

  app.get(API_ROUTES.job, async (request) => jobsService.view(parseBody(jobParameters, request.params).jobId));
}
