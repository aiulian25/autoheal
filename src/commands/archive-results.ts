import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dockerSocketPathOf } from "../config/runner-config.js";
import { DockerClient } from "../runner/docker-client.js";
import { ResultJournal, type ResultReport } from "../runner/result-journal.js";
import {
  AUTOHEAL_RUNNER_COMMAND,
  CONTAINER_STATE_RUNNING,
  EXIT_FAILURE,
  EXIT_SUCCESS,
  RUNNER_MESSAGES,
} from "../shared/constants.js";
import { describeError } from "../shared/errors.js";

const ARCHIVE_VERSION = 1;
const OWNER_ONLY = 0o600;
// Fails where the file is already there: an archive is never written over.
const NEW_FILE_ONLY = "wx";

/** What the command needs of the runner's engine: its results, and whether its runner is running. */
export interface ResultArchiveSource {
  runnerRuns(): Promise<boolean>;
  journal(): Promise<Pick<ResultJournal, "finished" | "forget" | "held">>;
}

/** The engine the runner uses, as its own `DOCKER_SOCKET_PATH` names it: never another engine's results. */
export function resultArchiveSource(environment: NodeJS.ProcessEnv): ResultArchiveSource {
  const docker = new DockerClient(dockerSocketPathOf(environment));
  return {
    runnerRuns: async () =>
      (await docker.containerSummaries()).some(
        (container) =>
          container.State === CONTAINER_STATE_RUNNING && AUTOHEAL_RUNNER_COMMAND.test(container.Command ?? ""),
      ),
    journal: () => ResultJournal.open(docker),
  };
}

const archiveText = (results: readonly ResultReport[], at: number) =>
  `${JSON.stringify({ version: ARCHIVE_VERSION, archivedAt: new Date(at).toISOString(), results }, null, 2)}\n`;

/**
 * The way out for a runner that has no control plane to hand its results to, and whose journal is full: its finished
 * results are written to a new file, the file is read back, and only then is their room in the journal freed.
 * Nothing goes without that file, an action still unfinished stays where it is, and the runner must be stopped
 * meanwhile, as it alone may write its journal.
 */
export async function runArchiveResults(
  commandArguments: string[],
  output: Pick<Console, "log" | "error"> = console,
  source: ResultArchiveSource = resultArchiveSource(process.env),
  clock: () => number = Date.now,
): Promise<number> {
  const [file] = commandArguments;
  if (file === undefined || file === "") {
    output.error(RUNNER_MESSAGES.archiveUsage);
    return EXIT_FAILURE;
  }
  if (existsSync(file)) {
    output.error(RUNNER_MESSAGES.archiveExists(file));
    return EXIT_FAILURE;
  }
  try {
    if (await source.runnerRuns()) {
      output.error(RUNNER_MESSAGES.archiveRunnerRuns);
      return EXIT_FAILURE;
    }
    const journal = await source.journal();
    const finished = journal.finished();
    const held = journal.held();
    if (finished.length === 0) {
      output.log(RUNNER_MESSAGES.archiveNothing(held));
      return EXIT_SUCCESS;
    }
    const text = archiveText(finished, clock());
    writeFileSync(file, text, { flag: NEW_FILE_ONLY, mode: OWNER_ONLY });
    if (readFileSync(file, "utf8") !== text) {
      output.error(RUNNER_MESSAGES.archiveUnverified(file));
      return EXIT_FAILURE;
    }
    const freed = await journal.forget(finished);
    output.log(RUNNER_MESSAGES.archived(freed, file, held - freed));
    return EXIT_SUCCESS;
  } catch (error) {
    output.error(describeError(error));
    return EXIT_FAILURE;
  }
}
