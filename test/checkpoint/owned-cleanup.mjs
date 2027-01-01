// What the application runtime check uses to reach its engine and to clean up after itself: only what it made, by
// name, on the engine it made it on, saying what it could not remove.
const DEFAULT_SOCKET = "/var/run/docker.sock";
const SOCKET_SCHEME = "unix://";
const STOP_SECONDS = 5;
export const FIXTURE_LABEL = "autoheal.fixture";
export const JOURNAL_LABEL = "autoheal.application-backup.journal";
const JOURNAL_RECORD_LABEL = "autoheal.application-backup.record";

/** The socket of the engine the docker command is pointed at; refused where DOCKER_HOST names an engine with none. */
export function engineSocket(environment) {
  const host = environment.DOCKER_HOST ?? "";
  if (host !== "" && !host.startsWith(SOCKET_SCHEME)) {
    throw new Error(`This check talks to the Docker engine by its socket, and DOCKER_HOST names none: ${host}`);
  }
  return host === "" ? DEFAULT_SOCKET : host.slice(SOCKET_SCHEME.length);
}

const membersOf = (volume) => {
  try {
    return JSON.parse(volume.Labels?.[JOURNAL_RECORD_LABEL] ?? "{}").members ?? [];
  } catch {
    return [];
  }
};

/**
 * Removes the run's containers and volumes, and the recovery records that name its containers, then looks again at
 * what is there. Gives back what is still there, each with why its removal failed where the engine said; nothing
 * that the run did not name is removed, or looked at beyond telling whether it is the run's.
 */
export async function removeOwned(docker, { prefix, containers, volumes }) {
  const refused = new Map();
  const attempt = async (name, work) => {
    try {
      await work();
    } catch (error) {
      refused.set(name, error instanceof Error ? error.message : String(error));
    }
  };
  // Whether a container is there: yes, no, or not known, with why. An engine that does not answer has not said it is
  // gone, and what is not known to be gone is never reported as removed.
  const UNKNOWN = Symbol("unknown");
  const unseen = new Map();
  const there = async (name) => {
    try {
      const found = (await docker.inspect(name)) !== null;
      unseen.delete(name);
      return found;
    } catch (error) {
      unseen.set(name, error instanceof Error ? error.message : String(error));
      return UNKNOWN;
    }
  };
  const labelled = (label) => docker.volumes(label).catch(() => null);
  const ownJournals = (listed) =>
    listed.filter((volume) => membersOf(volume).some((member) => member.name?.startsWith(prefix)));

  for (const name of containers) {
    // One that could not be looked at is still the run's own, by name: its removal is tried all the same.
    if ((await there(name)) === false) continue;
    await docker.stop(name, STOP_SECONDS).catch(() => undefined);
    await attempt(name, () => docker.removeStopped(name));
  }
  for (const volume of ownJournals((await labelled(JOURNAL_LABEL)) ?? [])) {
    await attempt(volume.Name, () => docker.removeVolume(volume.Name));
  }
  const made = new Set(((await labelled(FIXTURE_LABEL)) ?? []).map((volume) => volume.Name));
  for (const name of volumes.filter((volume) => made.has(volume))) {
    await attempt(name, () => docker.removeVolume(name));
  }

  const why = (name) => (refused.has(name) ? ` (${refused.get(name)})` : "");
  const left = [];
  for (const name of containers) {
    const found = await there(name);
    if (found === true) left.push(`container ${name}${why(name)}`);
    if (found === UNKNOWN)
      left.push(`container ${name} could not be looked at, so it may remain (${unseen.get(name)})`);
  }
  const [fixtures, journals] = [await labelled(FIXTURE_LABEL), await labelled(JOURNAL_LABEL)];
  if (fixtures === null || journals === null) {
    return [...left, "volumes could not be listed, so these may remain: " + volumes.join(", ")];
  }
  const still = new Set(fixtures.map((volume) => volume.Name));
  for (const name of volumes.filter((volume) => still.has(volume))) left.push(`volume ${name}${why(name)}`);
  for (const volume of ownJournals(journals)) left.push(`recovery record ${volume.Name}${why(volume.Name)}`);
  return left;
}
