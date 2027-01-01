import { dockerSocketPathOf } from "../config/runner-config.js";
import { DockerClient } from "../runner/docker-client.js";
import { ClearingIncomplete, ShutdownJournal } from "../runner/shutdown-journal.js";
import { EXIT_FAILURE, EXIT_SUCCESS, RUNNER_MESSAGES } from "../shared/constants.js";
import { describeError } from "../shared/errors.js";

const CLEAR = "--clear";

type JournalStore = ConstructorParameters<typeof ShutdownJournal>[0];

/**
 * The records of the engine the runner uses, as its own `DOCKER_SOCKET_PATH` names it, or Docker's usual socket: never
 * another engine's, which this runner did not write and must not clear.
 */
export const recoveryJournal = (
  environment: NodeJS.ProcessEnv,
  connect: (socketPath: string) => JournalStore = (socketPath) => new DockerClient(socketPath),
) => new ShutdownJournal(connect(dockerSocketPathOf(environment)));

/**
 * What a runner will not start over, and the way past it. A runner that finds an operation interrupted part-way
 * refuses to start, because one of them may have half-applied something destructive and it cannot tell. This says
 * what those operations were; with `--clear` it drops the records, which is a person saying "I have looked".
 *
 * Nothing is undone and nothing is retried: the records are notes that something was in flight, not the work.
 */
export async function runRecover(
  commandArguments: string[],
  output: Pick<Console, "log" | "error"> = console,
  journal: Pick<ShutdownJournal, "blocking" | "clearBlocking"> = recoveryJournal(process.env),
): Promise<number> {
  const clearing = commandArguments.includes(CLEAR);
  try {
    const blocking = await journal.blocking();
    if (blocking.length === 0) {
      output.log(RUNNER_MESSAGES.recoveryNothing);
      return EXIT_SUCCESS;
    }
    for (const record of blocking) {
      output.log(RUNNER_MESSAGES.recoverySaid(record));
    }
    if (!clearing) {
      output.log(RUNNER_MESSAGES.recoveryHowTo);
      return EXIT_SUCCESS;
    }
    // Exactly what was listed above: anything that has moved on since clears nothing.
    const cleared = await journal.clearBlocking(blocking);
    output.log(RUNNER_MESSAGES.recoveryCleared(cleared.length));
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof ClearingIncomplete) output.log(RUNNER_MESSAGES.recoveryCleared(error.cleared.length));
    output.error(describeError(error));
    return EXIT_FAILURE;
  }
}
