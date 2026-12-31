import { GROUP_COMMIT_VOLUME } from "../shared/constants.js";
import type { DockerClient } from "./docker-client.js";

const nameOf = (providerId: string) => `${GROUP_COMMIT_VOLUME.prefix}${providerId}`;

/**
 * Group updates that verified, each recorded by its new provider's id before any original goes: an original a clean-up
 * leaves is then one to remove, never a roll back to wait for. Kept as a labelled volume on the same engine, as the
 * roll back journal is, so a restart of the runner keeps it.
 */
export class GroupCommits {
  constructor(private readonly docker: Pick<DockerClient, "volumes" | "createVolume" | "removeVolume">) {}

  record(providerId: string): Promise<void> {
    return this.docker.createVolume(nameOf(providerId), { [GROUP_COMMIT_VOLUME.label]: providerId });
  }

  async committed(providerId: string): Promise<boolean> {
    return (await this.docker.volumes(`${GROUP_COMMIT_VOLUME.label}=${providerId}`)).length > 0;
  }

  settle(providerId: string): Promise<void> {
    return this.docker.removeVolume(nameOf(providerId));
  }
}
