import { COMPOSE_FILE } from "./install.js";
import {
  CHASSIS_TYPE_PATH,
  DOCKER_GID_COMMAND,
  DOCKER_GID_SETTING,
  ENV_JOIN_CODE,
  HEREDOC_END,
  NVIDIA_CONTAINER_HOOK,
  NVIDIA_GPUS_PATH,
  PORTABLE_CHASSIS_TYPES,
  RUNNER_COMPOSE,
  RUNNER_GPU_OVERRIDE,
  RUNNER_GPU_OVERRIDE_FILE,
  RUNNER_IMAGE_FILE,
  RUNNER_INSTALL_DIRECTORY,
  RUNNER_NAS_TEXT,
} from "./constants.js";

// Set when the runner was given the GPU here, so that starting without it undoes only that.
const GIVEN = "autoheal_gpu";

/**
 * A host with an NVIDIA card, Docker's toolkit for it and no laptop's chassis gives the runner the GPU for its dial,
 * never over an override already there. Should Docker refuse it, the runner starts without.
 */
const gpuLines = [
  `${GIVEN}=`,
  `case "$(cat ${CHASSIS_TYPE_PATH} 2>/dev/null)" in ${PORTABLE_CHASSIS_TYPES.join("|")}) ;; *) [ -n "$(ls ${NVIDIA_GPUS_PATH} 2>/dev/null)" ] && command -v ${NVIDIA_CONTAINER_HOOK} >/dev/null && (set -C; cat > ${RUNNER_GPU_OVERRIDE_FILE}) <<'${HEREDOC_END}' && ${GIVEN}=1`,
  RUNNER_GPU_OVERRIDE.trimEnd(),
  HEREDOC_END,
  ";; esac",
];

/**
 * One paste on the new host: a folder with the runner's compose file and an owner-only .env holding
 * the join code and the Docker socket's group (read there, when pasted), the GPU where it fits, then the start.
 * Each step runs only if the one before it worked: where the folder cannot be made or entered, nothing is written
 * into the folder the paste was made in, whose own Compose file and .env may be someone's, and nothing is started.
 * It is pasted into a person's own shell, so it stops by going no further, never by leaving that shell.
 */
export const installCommand = (image: string, joinCode: string) =>
  [
    `mkdir -p ${RUNNER_INSTALL_DIRECTORY} && cd ${RUNNER_INSTALL_DIRECTORY} &&`,
    `cat > ${COMPOSE_FILE} <<'${HEREDOC_END}' &&`,
    RUNNER_COMPOSE(image).trimEnd(),
    HEREDOC_END,
    `cat > .env <<${HEREDOC_END} &&`,
    `${ENV_JOIN_CODE}=${joinCode}`,
    `${DOCKER_GID_SETTING}=${DOCKER_GID_COMMAND}`,
    HEREDOC_END,
    "chmod 600 .env && {",
    ...gpuLines,
    `docker compose up -d || { [ -n "$${GIVEN}" ] && rm ${RUNNER_GPU_OVERRIDE_FILE} && docker compose up -d; }`,
    "}",
  ].join("\n");

/**
 * A new join code for a runner already installed, run in its folder: it takes the old code's place in the .env, which
 * keeps the rest as it was, and Compose starts the runner again with it. A join code has no character sed treats as
 * special, nor the quote.
 */
export const rejoinCommand = (joinCode: string) =>
  `sed -i 's|^${ENV_JOIN_CODE}=.*|${ENV_JOIN_CODE}=${joinCode}|' .env && docker compose up -d`;

const NAS_SCRIPT_END = "AUTOHEAL_INSTALL";
const NAS_NEW_SUFFIX = ".autoheal-new";
const NAS_OLD_SUFFIX = ".autoheal-old";
// What Docker says where the machine's kernel cannot limit a container's CPU: the one refusal a start without the
// limit answers.
const NAS_CPU_LIMIT_REFUSAL = "nanocpus|cpu cfs";
// Where a NAS keeps its tools, which sudo's own path often leaves out.
const NAS_PATH_LINE = 'PATH="$PATH:/usr/local/bin:/usr/syno/bin:/opt/bin"; export PATH';
const COMPOSE_CHOICE = [
  'if docker compose version >/dev/null 2>&1 </dev/null; then compose="docker compose"',
  "elif command -v docker-compose >/dev/null 2>&1; then compose=docker-compose",
  `else echo "${RUNNER_NAS_TEXT.noCompose}" >&2; exit 1; fi`,
];

// A step for a runner already on a NAS, under sudo as Docker needs there. The Compose it has is found before anything
// is changed, so a machine with neither stops with its settings as they were, and the one found is the only one tried:
// when it fails, that is what the person is told.
const nasStep = (lines: readonly string[]) =>
  [`sudo sh <<'${NAS_SCRIPT_END}'`, NAS_PATH_LINE, ...COMPOSE_CHOICE, ...lines, NAS_SCRIPT_END].join("\n");
const IN_RUNNER_FOLDER = `[ -f ${COMPOSE_FILE} ] && [ -f .env ] || { echo "${RUNNER_NAS_TEXT.notItsFolder}" >&2; exit 1; }`;

/** The same new join code for a runner on a NAS, pasted in its folder. */
export const nasRejoinCommand = (joinCode: string) =>
  nasStep([
    IN_RUNNER_FOLDER,
    `sed -i 's|^${ENV_JOIN_CODE}=.*|${ENV_JOIN_CODE}=${joinCode}|' .env && $compose up -d </dev/null`,
  ]);

/** A NAS runner brought by hand to the image its Compose file names, pasted in its folder. */
export const NAS_UPDATE_COMMAND = nasStep([IN_RUNNER_FOLDER, "$compose pull </dev/null && $compose up -d </dev/null"]);

/** Starts a NAS runner again with what its .env now says. One line, as it is shown in the middle of a sentence. */
export const nasApplyCommand = (folder: string) =>
  `sudo sh -c '${[NAS_PATH_LINE, `cd ${folder} || exit 1`, COMPOSE_CHOICE.join("; "), "$compose up -d"].join("; ")}'`;

/** An image named with no registry or account is one this installation built itself: nothing can download it. */
export const imageCanBePulled = (image: string) => image.includes("/");

/** Made where the dashboard runs, for a host that cannot download the image. */
// It says nothing when it works, so it ends by showing where the file went and how big it is.
export const imageCopyCommand = (image: string) =>
  `docker save ${image} | gzip -1 > ~/${RUNNER_IMAGE_FILE} && ls -lh ~/${RUNNER_IMAGE_FILE}`;

const imageLines = (image: string, folder: string) =>
  imageCanBePulled(image)
    ? []
    : [
        `if ! docker image inspect ${image} >/dev/null 2>&1 </dev/null; then`,
        `  [ -f ${RUNNER_IMAGE_FILE} ] || { echo "${RUNNER_NAS_TEXT.noImage(folder)}" >&2; exit 1; }`,
        `  docker load -i ${RUNNER_IMAGE_FILE} </dev/null || exit 1`,
        "fi",
      ];

/**
 * The same runner for a Synology or another NAS: one paste that runs under sudo, as Docker needs there, in the folder
 * its containers live in. It reads none of the machine's files, as these have no systemd or OS updates to report, and
 * has no GPU to look for. Some of their kernels cannot limit a container's CPU, so it starts without that limit then.
 * The shell reads this script from its input, so nothing it runs may be left reading from there too.
 */
export const nasInstallCommand = (image: string, joinCode: string, folder: string) => {
  // Both files are written beside the ones in use and take their places only once both are whole: a write that fails
  // leaves the pair that was there, and nothing is started from half of a new one.
  const newCompose = `${COMPOSE_FILE}${NAS_NEW_SUFFIX}`;
  const newEnv = `.env${NAS_NEW_SUFFIX}`;
  const oldCompose = `${COMPOSE_FILE}${NAS_OLD_SUFFIX}`;
  const giveUp = `{ rm -f ${newCompose} ${newEnv}; echo "${RUNNER_NAS_TEXT.notWritten(folder)}" >&2; exit 1; }`;
  return [
    `sudo sh <<'${NAS_SCRIPT_END}'`,
    NAS_PATH_LINE,
    `mkdir -p ${folder} && cd ${folder} || exit 1`,
    ...COMPOSE_CHOICE,
    ...imageLines(image, folder),
    `cat > ${newCompose} <<'${HEREDOC_END}' || ${giveUp}`,
    RUNNER_COMPOSE(image, false).trimEnd(),
    HEREDOC_END,
    "umask 077",
    `cat > ${newEnv} <<${HEREDOC_END} || ${giveUp}`,
    `${ENV_JOIN_CODE}=${joinCode}`,
    `${DOCKER_GID_SETTING}=${DOCKER_GID_COMMAND}`,
    HEREDOC_END,
    // The Compose file in use is kept aside until the .env has followed it in, and put back if it cannot.
    `rm -f ${oldCompose}; [ ! -e ${COMPOSE_FILE} ] || cp -p ${COMPOSE_FILE} ${oldCompose} || ${giveUp}`,
    `mv -f ${newCompose} ${COMPOSE_FILE} || { rm -f ${oldCompose}; ${giveUp.slice(2)}`,
    `mv -f ${newEnv} .env || { if [ -e ${oldCompose} ]; then mv -f ${oldCompose} ${COMPOSE_FILE}; else rm -f ${COMPOSE_FILE}; fi; ${giveUp.slice(2)}`,
    `rm -f ${oldCompose}`,
    // Started once. Only a kernel that cannot limit a container's CPU gets a second start, without that limit; any
    // other failure is told as it is.
    "started=$($compose up -d 2>&1 </dev/null); status=$?",
    '[ -z "$started" ] || echo "$started" >&2',
    `if [ "$status" -ne 0 ] && echo "$started" | grep -qiE '${NAS_CPU_LIMIT_REFUSAL}'; then`,
    `  sed -i '/^ *cpus:/d' ${COMPOSE_FILE} && $compose up -d </dev/null`,
    "  status=$?",
    "fi",
    'exit "$status"',
    NAS_SCRIPT_END,
  ].join("\n");
};
