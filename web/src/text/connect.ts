import {
  HOST_KIND,
  HOST_PACKAGES,
  OLD_CONTAINER_SUFFIX,
  type HostPackagesSetting,
  SSH_STATE,
  type SshState,
} from "../../../src/shared/constants.js";

/** Connecting a host, over SSH or with a runner. */
export const CONNECT_TEXT = {
  // Hosts reached over SSH: adding one, its page, and the keys Autoheal signs in with.
  ssh: {
    add: {
      whereStep: "Where it is",
      next: "Next",
      address: "Address",
      addressPlaceholder: "e.g. 192.168.10.50",
      port: "Port",
      user: "User",
      keyStep: "Your key",
      useKey: "Use this key",
      chosen: (fingerprint: string) => `Signing in with the key ${fingerprint}`,
      madeIntro: (user: string) => `On the host, as ${user}, run each of these in turn:`,
      fromIntro: (address: string) =>
        `To let only this dashboard (${address}) use the key, use this line for the second:`,
      groupNote: "Only if the user is not in the docker group yet; then sign out and in, or run newgrp docker.",
      checkNote: "This works without sudo once the user is in the group.",
      download: "Download the private key",
      downloadNote: "Only now, if you want a copy: Autoheal keeps it sealed and never shows it again.",
      connectStep: "Connect",
      connect: "Connect",
      change: "Change",
      cancel: "Cancel",
      fingerprintIntro: "The host offered this key. Compare it with what the host itself prints:",
      withDocker: "Docker is there: Autoheal looks after its containers as well as its system.",
      noDocker:
        "No Docker on this machine: Autoheal watches its system (load, memory, disks, temperatures, packages). If Docker is installed later, its containers show by themselves.",
      notUsable: (user: string) =>
        `Docker is there, but ${user} may not use it: Autoheal watches the system only until ${user} is in the docker group, if you want its containers looked after too:`,
      switchTitle: "Switch to SSH",
      switchExplanation:
        "From now on Autoheal reaches this machine over SSH, as the same host: its name, history, tasks and incidents stay. Once you trust its host key, its runner's token stops working, and you remove the runner.",
      switchTrust: "Trust and switch",
      switched: (label: string) => `${label} is now reached over SSH.`,
      removeRunner:
        "Now remove its runner: on the host, in the folder holding the runner's compose file (autoheal, where its install command put it), run this. Until it is gone Autoheal waits, so two never look after the same containers; it takes over within a minute after.",
      close: "Close",
      rootOffer: "Its root password can be saved any time, for Autoheal to run root commands there by itself: ",
      rootOfferLink: "on its page",
    },
    host: {
      title: "Over SSH",
      signsInAs: (user: string, address: string, port: number) => `${user}@${address}:${port}`,
      signsInAsLabel: "Signs in as",
      keyLabel: "With the key",
      sharedWith: (hosts: readonly string[]) => `also signs in to ${hosts.join(", ")}`,
      hostKey: "Host key",
      edit: "Edit connection",
      testAndSave: "Test and save",
      nothingUntil:
        "Nothing changes until Autoheal has signed in this way. Then its runner restarts, as when its settings are saved.",
      otherHostKey: (address: string, fingerprint: string) =>
        `${address} answers with another host key, ${fingerprint}. Compare it on that machine before trusting it:`,
      trustAndSave: "Trust it, and save",
      connectionSaved: "Signed in, and saved.",
      changed: (trusted: string, offered: string) =>
        `The host's key changed: ${trusted} was trusted, and it now offers ${offered}. Compare it on the host before trusting it.`,
      trustNew: "Trust the new key",
      rootTitle: "Root commands",
      rootState: {
        none: "no password saved",
        saved: (method: string) => `runs them through ${method}, password saved`,
      },
      rootExplanation:
        "Save the machine's root password (or your user's, if it may use sudo), and Autoheal runs root commands there by itself, such as operating system updates. It is checked on the machine first, kept sealed, and never shown again.",
      rootPassword: "Root or sudo password",
      rootSave: "Check and save",
      rootSaved: (method: string) => `Saved: Autoheal runs root commands through ${method}.`,
      rootRemove: "Remove the password",
      rootRemoveConfirm: "Remove the saved password? Autoheal can no longer run root commands on this machine.",
      interruptedTitle: "What holds its runner back",
      interruptedExplanation:
        "Its runner will not start over these: each was interrupted part-way, and nothing on the machine says how it ended. Look at what each was changing first. Clearing them undoes nothing and runs nothing again.",
      systemOnly:
        "No Docker here: Autoheal watches this machine's system. Its containers show by themselves if Docker is installed.",
      settingsTitle: "Settings",
      settingsState: {
        dryRun: "reports only",
        acting: "acts for real",
        access: "shells and files allowed",
        noAccess: "no shells or files",
        nothingProtected: "nothing protected",
        protectedCount: (count: number) => `${count} protected`,
      },
      settingsExplanation: "What a runner's .env would say, for this host.",
      dryRun: "Dry run: report what it would do, change nothing",
      protectedContainers: "Protected containers",
      protectedHint: "Names, separated by spaces or commas: never restarted, updated or removed",
      containerAccess: "Let people open shells, browse files and edit containers here",
      hostTerminal: "Let people open a shell on this host itself",
      hostDeploy: "Let people add containers here, and open or change its stacks' files",
      hostFilesystems: "Disks to report",
      hostFilesystemsHint: "Host paths, separated by spaces or commas: every local disk when empty",
      hostPackages: "Operating system packages",
      packageChoices: {
        [HOST_PACKAGES.off]: "Leave them alone",
        [HOST_PACKAGES.check]: "Check, and install what I tick",
        [HOST_PACKAGES.apply]: "Also install security fixes by itself",
      } satisfies Record<HostPackagesSetting, string>,
      checkpointLimit: "Data kept aside before an update (GB, 0 for none)",
      save: "Save",
      saved: "Saved",
    },
    // Where a runner host shows its runner's version.
    connection: "Connection",
    // The control plane's own machine: no runner of its own, its Docker reached from inside Autoheal's container.
    inPlace: "looked after from Autoheal's own container",
    inPlaceWaiting: "waiting",
    // A runner host whose runner runs another version than Autoheal: what to run in its runner's folder.
    runnerBehind: (runner: string, autoheal: string) =>
      `Its runner runs ${runner}, and Autoheal ${autoheal}. Update it to Autoheal's release, from here or from whatever manages that host's containers.`,
    updateRunner: "Update runner",
    updateRunnerConfirm: (host: string) =>
      `Update the runner on ${host}? It replaces itself with the newest image behind its tag, and ${host} reports nothing for about a minute.`,
    updateRunnerAsked:
      "Asked. The runner pulls Autoheal's release and is replaced in a moment, keeping its settings; it is put back if the new one does not come back healthy. This goes once it reports the new release.",
    orOnHost: "Or run this on that host, in the runner's folder:",
    orOnNas: "On a NAS, in the runner's folder, paste this one instead:",
    // How its last update from here went, as the runner reports it, where its version does not already say.
    runnerUpdating: "An update of this runner is under way.",
    runnerUpdateFailed: (said: string) => `Its last update from here did not go through: ${said}`,
    runnerUpdateUnsaid: "its helper's log could not be read.",
    states: {
      [SSH_STATE.connecting]: "connecting over SSH",
      [SSH_STATE.connected]: "connected over SSH",
      [SSH_STATE.hostKeyOffered]: "waiting for its host key to be trusted",
      [SSH_STATE.hostKeyChanged]: "its host key changed",
      [SSH_STATE.authenticationFailed]: "the key was refused",
      [SSH_STATE.unreachable]: "unreachable over SSH",
      [SSH_STATE.closed]: "not connected",
    } satisfies Record<SshState, string>,
    since: (state: string, ago: string) => `${state} since ${ago}`,
    // Connected, and its runner turned away by what was interrupted part-way: what, and the way past it, follow.
    heldBack: "its runner is held back",
  },
  // The key a host signs in with, wherever it is chosen: one kept, named by the hosts using it, or one given now.
  sshKeyPicker: {
    key: "Key",
    chooseKey: "Choose a key",
    now: (fingerprint: string) => `Its key now · ${fingerprint}`,
    usedBy: (hosts: readonly string[], fingerprint: string) => {
      const named = hosts.length === 1 ? hosts[0] : `${hosts.slice(0, -1).join(", ")} and ${hosts.at(-1)}`;
      return `The key ${named} ${hosts.length === 1 ? "uses" : "use"} · ${fingerprint}`;
    },
    fresh: (fingerprint: string) => `A new key · ${fingerprint}`,
    pasteKey: "Paste a private key…",
    makeKey: "Make a new key…",
    privateKey: "Private key",
    privateKeyPlaceholder: "-----BEGIN OPENSSH PRIVATE KEY-----",
    passphrase: "Passphrase",
    pastePassphraseHint: "The key's own passphrase, if it has one. Autoheal keeps it sealed with the key.",
    makePassphraseHint:
      "Encrypts the private key you download, as ssh-keygen does. Autoheal keeps the key and the passphrase sealed.",
    make: "Make the key",
    commands: "Show the commands that let this key in on the host",
    newKeyCommands: "A new key? Show the commands to run on the host",
  },
  // What holds a host's runner back, wherever the host shows: what to look at for each, and the way past it.
  heldBack: {
    advice: {
      replaced: (name: string) =>
        `Check ${name} runs, on the image you meant: its earlier copy may still wait as ${name}${OLD_CONTAINER_SUFFIX}.`,
      packages: "Check its package manager finished: an upgrade cut short can leave it half done.",
      other: "Check what it was changing on the machine.",
    },
    clear: "I have looked: clear it and start",
    confirm: "Clear these records and start the runner? Nothing is undone or run again.",
  },
  // The dashed tile at the end of the host grid, and the dialog it opens to connect a new host.
  connectHost: {
    tile: "Connect a new host",
    title: "Connect a new host",
    name: "Name",
    namePlaceholder: "e.g. mini",
    nameOptional: "Leave empty to use the machine's own hostname.",
    connection: "Connection",
    via: {
      [HOST_KIND.ssh]: { label: "SSH", note: "Any Linux machine: Autoheal signs in with a key. Docker is optional." },
      [HOST_KIND.runner]: {
        label: "Runner container",
        note: "A small container on the host itself: for Synology, or where SSH is not wanted.",
      },
    },
    address: "Address",
    addressPlaceholder: "e.g. 192.168.10.50",
    port: "Port",
    user: "User",
    test: "Test connection",
    testing: (address: string, port: number, user: string) => `Signing in to ${address}:${port} as ${user}…`,
    signedIn: (user: string) => `Signed in as ${user}.`,
    add: "Add host",
    trust: "Trust and add host",
    cancel: "Cancel",
    // Cancel asked while a key or a host was still being made: it is taken back once it is.
    cancelWaits: "Cancelling once what is being made is done, so it is taken back too…",
    runnerAddress: "Dashboard address, as the host reaches it",
    makeCommand: "Make install command",
    paste: (label: string) =>
      `Paste this once into a terminal on ${label}. It holds ${label}'s join code, shown only now: keep it to yourself.`,
    done: "Done",
  },
} as const;
