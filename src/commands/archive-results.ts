import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dockerSocketPathOf } from "../config/runner-config.js";
import { DockerClient } from "../runner/docker-client.js";
import { ResultJournal, claimForArchive, releaseArchiveClaim, type ResultReport } from "../runner/result-journal.js";
import {
  AUTOHEAL_JOURNAL_WRITER_COMMAND,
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

/** What the command needs of the runner's engine: its results, who else may write them, and a claim on them. */
export interface ResultArchiveSource {
  runnerRuns(): Promise<boolean>;
  journal(): Promise<Pick<ResultJournal, "finished" | "forget" | "held">>;
  claim(at: number): Promise<void>;
  release(): Promise<void>;
}

/** The engine the runner uses, as its own `DOCKER_SOCKET_PATH` names it: never another engine's results. */
export function resultArchiveSource(environment: NodeJS.ProcessEnv): ResultArchiveSource {
  const docker = new DockerClient(dockerSocketPathOf(environment));
  return {
    // A runner, or the dashboard, which runs this machine's runner in place: either may write this journal.
    runnerRuns: async () =>
      (await docker.containerSummaries()).some(
        (container) =>
          container.State === CONTAINER_STATE_RUNNING && AUTOHEAL_JOURNAL_WRITER_COMMAND.test(container.Command ?? ""),
      ),
    journal: () => ResultJournal.open(docker, undefined, true),
    claim: (at) => claimForArchive(docker, at),
    release: () => releaseArchiveClaim(docker),
  };
}

const archiveText = (results: readonly ResultReport[], at: number) =>
  `${JSON.stringify({ version: ARCHIVE_VERSION, archivedAt: new Date(at).toISOString(), results }, null, 2)}\n`;
const keyOf = (report: Pick<ResultReport, "kind" | "id">) => `${report.kind}:${report.id}`;

// After a freeing that did not answer as expected: the journal read again, as the next runner would read it, says
// which of the archived results went. The archive is kept whatever it says.
async function lookedAgain(source: ResultArchiveSource, file: string, archived: readonly ResultReport[]) {
  try {
    const still = new Set((await source.journal()).finished().map(keyOf));
    const kept = archived.filter((report) => still.has(keyOf(report))).length;
    return RUNNER_MESSAGES.archiveUncertain(file, archived.length - kept, kept);
  } catch {
    return RUNNER_MESSAGES.archiveUnknown(file);
  }
}

// The results, written to a new file and read back, then freed: with the journal claimed from before it is read to
// after it is freed, and no runner running at either end.
async function archived(source: ResultArchiveSource, file: string, output: Pick<Console, "log" | "error">, at: number) {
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
  const text = archiveText(finished, at);
  writeFileSync(file, text, { flag: NEW_FILE_ONLY, mode: OWNER_ONLY });
  if (readFileSync(file, "utf8") !== text) {
    output.error(RUNNER_MESSAGES.archiveUnverified(file));
    return EXIT_FAILURE;
  }
  if (await source.runnerRuns()) {
    output.error(RUNNER_MESSAGES.archiveRunnerStarted(file));
    return EXIT_FAILURE;
  }
  const freed = await journal.forget(finished).catch(() => null);
  if (freed === null) {
    output.error(await lookedAgain(source, file, finished));
    return EXIT_FAILURE;
  }
  output.log(RUNNER_MESSAGES.archived(freed, file, held - freed));
  return EXIT_SUCCESS;
}

/**
 * The way out for a runner that has no control plane to hand its results to, and whose journal is full: its finished
 * results are written to a new file, the file is read back, and only then is their room in the journal freed.
 * Nothing goes without that file, an action still unfinished stays where it is, and no runner may write the journal
 * meanwhile: it is claimed first, so one that starts waits, and let go at the end.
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
  let code = EXIT_FAILURE;
  try {
    await source.claim(clock());
    code = await archived(source, file, output, clock());
  } catch (error) {
    output.error(describeError(error));
  }
  try {
    await source.release();
  } catch {
    output.error(RUNNER_MESSAGES.archiveClaimLeft);
    return EXIT_FAILURE;
  }
  return code;
}
