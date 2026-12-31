import { DockerClient } from "../../src/runner/docker-client.js";

const DEFAULT_SOCKET = "/var/run/docker.sock";
const SOCKET_SCHEME = "unix://";

const namedHost = (environment: NodeJS.ProcessEnv) => environment.DOCKER_HOST ?? "";
const namesNoSocket = (host: string) => host !== "" && !host.startsWith(SOCKET_SCHEME);

/**
 * The socket of the engine the docker command is pointed at here, for a client that talks to the engine itself. A
 * test that made things with the command and looked at them through a fixed socket could be on two engines at once.
 * An engine reached any other way has no socket here, and a test that needs one fails saying so.
 */
export function engineSocket(environment: NodeJS.ProcessEnv = process.env): string {
  const host = namedHost(environment);
  if (namesNoSocket(host)) {
    throw new Error(`This test talks to the Docker engine by its socket, and DOCKER_HOST names none: ${host}`);
  }
  return host === "" ? DEFAULT_SOCKET : host.slice(SOCKET_SCHEME.length);
}

/**
 * The id of the engine a client on that socket reaches; null where the engine has no socket here, so no such client
 * can be made. The command may still be pointed elsewhere, by a context say: its own id is what this is held against.
 */
export async function directEngineId(environment: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (namesNoSocket(namedHost(environment))) return null;
  return (await new DockerClient(engineSocket(environment)).info()).ID ?? null;
}
