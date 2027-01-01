import type { ApiErrorCode } from "../../../src/shared/api.js";
import {
  ENV_CONTAINER_ACCESS,
  ENV_HOST_TERMINAL,
  ENV_PUBLIC_BASE_URL,
  ENV_TRUSTED_PROXY_ADDRESSES,
  ENV_UPDATE_CHECKPOINT_LIMIT_GB,
  HOST_TERMINAL,
  RUNBOOK_CHARACTER_LIMIT,
  TERMINALS_PER_HOST,
  TOTP_PERIOD_SECONDS,
  TRUSTED_PROXY_MAXIMUM_ENTRIES,
  TRUSTED_PROXY_WIDEST_PREFIX,
} from "../../../src/shared/constants.js";

// An answer that said it went well but cannot be read: a request that changes something may or may not have been done.
export const UNREADABLE_ANSWER_TEXT = {
  read: "The dashboard's answer could not be read. Try again.",
  write:
    "The dashboard's answer could not be read, so it is not known whether this was done. Look before asking again.",
} as const;

// Every code the API can answer with; the dashboard never shows a bare code.
export const ERROR_TEXT: Record<ApiErrorCode, string> = {
  topology_unavailable: "A connected runner supporting operation previews is required. Update the runner and retry.",
  topology_busy: "Operation review is busy. Wait a minute and refresh the review.",
  topology_preview_expired:
    "This operation review expired or no longer matches the request. Refresh it before continuing.",
  anomaly_not_found: "That trend observation is no longer available.",
  anomaly_changed: "The observation changed. Refresh it before recording feedback.",
  rollout_unavailable: "This workload does not meet the safe rollout requirements.",
  rollout_not_found: "That rollout is no longer available.",
  rollout_busy: "Another rollout is active. Hold or finish it first.",
  rollout_gate: "The rollout needs a fresh successful observation and explicit service review before promotion.",
  application_backup_unavailable: "Application backup is unavailable for this workload or runner.",
  application_backup_busy: "An application backup operation is already active.",
  application_backup_not_found: "That application backup record is no longer available.",
  application_backup_invalid: "The backup or its reviewed scope could not be verified.",
  application_backup_not_drilled:
    "This backup has not passed an isolated restore drill, so it cannot be restored yet. Run the drill on it first.",
  application_backup_recovery_required: "Data recovery is incomplete. Keep the workload stopped and resume recovery.",
  notification_queue_full: "Notification storage is full. Review pending deliveries before retrying.",
  notification_delivery_not_found: "That notification delivery is no longer available.",
  resource_forbidden: "Only this Autoheal's owner can do that.",
  permission_conflict: "This changed while you were editing. Reload it before saving.",
  invalid_request: "Some of what was sent is not valid",
  not_signed_in: "You are signed out. Sign in again.",
  password_change_required: "Change your password first.",
  second_factor_required: "Finish the two-step check first.",
  totp_setup_required: "Set up two-step sign-in first.",
  totp_already_enabled: "Two-step sign-in is already on for this account.",
  totp_setup_not_started: "Start the two-step setup again: show the code first.",
  clock_drift: "That code is right, but for another time than this server's. Set your phone's time to automatic.",
  stored_secret_unreadable:
    "This account's code was saved under another backup passphrase, so it cannot be checked. Use a recovery code or a passkey, or ask an admin to reset your code.",
  diagnostics_full: "Diagnostic preview capacity has been reached. Wait five minutes and retry.",
  live_streams_full:
    "This account has as many pages showing changes live as it may. Close one, and this page joins in by itself.",
  diagnostics_expired: "This diagnostic preview expired or was downloaded. Create a fresh preview.",
  maintenance_unsupported: "Update this host’s runner before enabling maintenance.",
  install_retry_refused:
    "That is not a second try at the failed install it names: its folder or name changed, someone else started it, or it has been tried again since. Choose a new folder.",
  saved_view_limit_reached: "You have as many saved views as can be kept. Remove one first.",
  saved_view_not_found: "That saved view is gone.",
  reboot_plan_busy: "Another reboot plan is still open. Finish or cancel it first.",
  reboot_plan_unreadable:
    "A saved reboot plan cannot be read, so whether a reboot is going on under it is unknown. It is kept as it is; resolve it before starting another.",
  reboot_plan_not_found: "That reboot plan is gone.",
  reboot_plan_unavailable:
    "One of those hosts cannot be in a plan: it has left the fleet, or it is the machine Autoheal itself runs on.",
  reboot_plan_not_ready: "It would not be safe to start now. Review it again to see why.",
  probe_limit_reached:
    "This host, or Autoheal as a whole, has as many service checks as it can keep. Remove one first.",
  probe_destination_refused:
    "That address is outside what you chose this check may reach, is one no check may ever reach, like a cloud metadata service, or the certificate to trust could not be read.",
  probe_not_found: "That service check is gone.",
  maintenance_full: "The maintenance window limit has been reached. Cancel an existing window first.",
  maintenance_not_found: "This maintenance window has ended. Refresh to see the current state.",
  maintenance_active: "Automatic work is paused during maintenance.",
  host_not_found: "That host is not enrolled.",
  unknown_runner: "That runner token is not known.",
  incident_not_found: "That incident does not exist.",
  work_item_not_found: "That approved action is not waiting any more.",
  result_conflict:
    "A different result has already been recorded for this action. Review its history before recovering it.",
  job_not_found: "That action does not exist any more.",
  runbook_not_found: "That runbook does not exist.",
  runbook_version_not_found: "That runbook version does not exist.",
  prompt_not_found: "No prompt is stored with that hash.",
  replay_not_found: "That replay does not exist.",
  backup_not_found: "That backup file is not there any more.",
  too_many_attempts: "Too many attempts. Wait a moment and try again.",
  misdirected_request: `This address is not the one Autoheal was set up for (${ENV_PUBLIC_BASE_URL}).`,
  not_found: "That does not exist.",
  wrong_credentials: "Wrong username or password.",
  wrong_code:
    "That code didn't match. Use the Autoheal entry named after this server's address in your authenticator app, or a recovery code you haven't used yet.",
  code_already_used: `That code was just used. Wait for the next one: a new code comes every ${TOTP_PERIOD_SECONDS} seconds.`,
  wrong_password: "The current password is wrong.",
  same_password: "The new password must be different.",
  password_policy: "That password does not meet the rules",
  username_taken: "That username is taken.",
  host_label_taken: "Another host already has that name.",
  jarvis_name_taken: "Another machine already goes by that name.",
  host_revoked: "This host's runner was revoked; nothing can be approved for it.",
  not_local_runner: "This machine's runner is not revoked, or this dashboard runs without one.",
  join_code_refused: "That join code was used already, or it expired.",
  not_runner_host: "Join codes are for a runner container on another machine: not a host over SSH, nor this one.",
  runbook_archived: "This runbook is archived; create a new one instead.",
  ssh_key_unreadable: "That key could not be read: check it is the whole private key, and its passphrase.",
  ssh_key_not_private: "That is a public key: give the private one, as in ~/.ssh/id_ed25519.",
  ssh_key_unsupported: "That kind of key is not supported: use an ed25519, ECDSA or RSA key.",
  ssh_key_not_found: "That SSH key is no longer there, or another backup passphrase sealed it: add it again.",
  ssh_key_in_use: "A host still signs in with that key: give it another key first.",
  ssh_host_refused_key: "The host refused that key for this user: check it is in ~/.ssh/authorized_keys there.",
  ssh_host_unreachable: "The host did not answer over SSH: check its address, its port and that sshd runs.",
  ssh_host_key_mismatch: "The host offered a different host key than the one compared: nothing was changed.",
  ssh_pending_not_found: "That host was waiting too long to be confirmed: add it again.",
  ssh_host_not_found: "That SSH host is no longer there.",
  host_has_no_docker:
    "This host reports no Docker, so it has no containers or images to act on. Its packages can still be updated.",
  self_update_unavailable:
    "Autoheal cannot update itself here: its container needs the Docker socket and its data volume, and the image to update to.",
  self_update_newest: "Autoheal already runs that image: there is nothing newer to update to.",
  self_update_registry_unreachable:
    "Its registry could not be reached, so whether a newer version is out is not known. Nothing was changed: try again later.",
  self_update_running: "An update of Autoheal is going on already.",
  self_update_recovery_blocked:
    "Autoheal cannot tell how its last update went, so it will not start another one until someone has looked at the record.",
  self_update_unsigned:
    "A signed-image rule covers Autoheal's image, and the new one is not signed by a publisher you trust, so nothing was changed.",
  ssh_switch_local_host:
    "This is the machine the dashboard runs on: Autoheal looks after it from its own container, not over SSH.",
  ssh_root_password_refused:
    "That password made neither sudo nor su work on the host: give root's password, or your user's if it may use sudo.",
  ssh_host_not_connected: "Autoheal is not connected to that host just now: try again once it shows as connected.",
  ssh_host_interrupted_changed:
    "What holds this host's runner back changed since this page showed it: nothing was cleared. Look at it again, then clear it.",
  ssh_host_runner_running:
    "That host's runner is running, or starting, so nothing it holds is cleared: what held it back is gone.",
  runbook_suggestion_not_found:
    "That case is no longer suggested: its draft was published or archived, or it stopped recurring.",
  not_awaiting_approval: "Someone already decided this incident.",
  invalid_target: "That container cannot be restarted from here (unknown or protected).",
  backup_unreadable: "That file is not a backup made with this passphrase, or it was changed after it was made.",
  not_an_autoheal_database: "That file decrypts, but it is not a healthy Autoheal database.",
  backup_too_new: "That backup comes from a newer Autoheal; run the newer image to restore it.",
  backup_secrets_unreadable:
    "That backup opens, but its sign-in codes and tokens were sealed under another backup passphrase: restoring it would lock accounts out.",
  backup_owner_unclear:
    "That backup has several active admins and none of them is the one it was set up with, so it cannot say whose " +
    "Autoheal it is. Choose another backup.",
  restore_drain_busy: "Restore did not start because work is still running. Nothing was replaced. Wait and try again.",
  restore_busy: "A database restore is already running. Wait for it to finish, then sign in again.",
  restore_maintenance:
    "Database restore maintenance is in progress or work has not drained yet. Wait and retry; sign in again after a successful restore.",
  restore_not_found: "That restore expired or was already used. Start again.",
  restore_superseded: "Another restore review was asked for since this one, so only that one is kept.",
  payload_too_large: "That file is too large.",
  runbook_too_long: `A runbook can be at most ${RUNBOOK_CHARACTER_LIMIT} characters.`,
  runbook_pattern_invalid: "Give a pattern for container and image runbooks, and none for every-incident ones.",
  csrf_failed: "The page is out of date. Reload it and try again.",
  task_not_found: "That task does not exist any more.",
  task_loop: "That would make a task wait on itself, or sit inside its own sub-task.",
  assignee_not_found: "That person is not an active user.",
  agent_cannot_take: "Autoheal only takes image updates and full disks.",
  not_dispatchable:
    "Ollama takes image updates, newer versions, a host's packages and escalated incidents, where the host's runner is out of dry-run and its .env lets it change apps.",
  not_from_compose:
    "Only a container started from a Compose file can be moved to a new version from here: its tag is changed in that file.",
  database_new_major:
    "A database's new major version needs a dump and a restore, not a new tag, so Ollama will not take it.",
  no_newer_version: "That version is no longer the newest one out: the list follows the host's next check.",
  runner_cannot_change_tags: `This host cannot change a tag: its .env turns off container access, installs or the data kept aside before an update (${ENV_UPDATE_CHECKPOINT_LIMIT_GB}=0), it is in dry-run, or its runner needs updating.`,
  container_not_found: "That container is not on the host any more.",
  restart_reset_unsupported: "This host's runner is too old to reset Autoheal's restarts: update it first.",
  checkpoint_exception_limit:
    "That's as many mounts as one container can have left out of copies: cover one again first.",
  checkpoint_exception_not_found: "That mount is covered by copies already.",
  job_unavailable: "This container's label turns updates off.",
  hands_off:
    "Autoheal can't change this container: its host protects it, its runner is in dry-run, or an update keeps it aside for rolling back.",
  update_run_busy: "This host is already updating containers one by one: wait for that run to end.",
  stack_restart_busy: "This host is already restarting a stack: wait for it to end.",
  stack_not_found: "This stack has no container here that Autoheal may restart.",
  no_update: "One of those has no new image waiting any more: the list follows the host's next check.",
  widget_key_not_found: "That key was already revoked.",
  session_not_found: "That session has already ended.",
  integration_from_environment: "The .env sets this one, so it can only be changed there.",
  container_access_off: `This host's .env turns off reaching inside its containers (${ENV_CONTAINER_ACCESS}=off), or its runner needs updating.`,
  host_terminal_off: `This host's .env turns off its terminal (${ENV_HOST_TERMINAL}=${HOST_TERMINAL.off}), or its runner needs updating.`,
  container_not_running: "That container is not running, so there is no shell to open in it.",
  terminal_not_found: "That shell has ended.",
  terminals_full: `${TERMINALS_PER_HOST} shells are open on this host, as many as it takes at once: close one first.`,
  runner_no_answer: "The host's runner did not answer in time: try again.",
  host_deploy_off: "This host cannot add containers: its .env says no, or its runner is older than this.",
  install_under_way:
    "Another install of this app is already on its way to this host, with other details than these. Nothing of this one was sent. Wait for that one to end, then install again.",
  ollama_unreachable:
    "No Ollama answered at that address: check it, and that Autoheal can reach it from where it runs.",
  backup_key_refused: "The dashboard would not open that backup's key.",
  router_unreachable: "Autoheal could not reach the router at that address.",
  router_login_refused: "The router refused that user and password.",
  router_certificate_unconfirmed: "Check the router's certificate first: nothing was sent to it.",
  router_certificate_changed:
    "The router showed a certificate other than the one trusted, so your password was not sent.",
  network_device_not_found: "That device is no longer listed. Reload the page.",
  network_snapshot_changed:
    "The firewall changed since this page showed it, or this page is older than the dashboard. Look again at what it shows now before confirming.",
  ollama_server_name_taken: "Another Ollama server already has that name.",
  ollama_server_not_found: "That Ollama server is no longer here. Reload the page.",
  model_not_found: "That Ollama server has no model by that name. Pull it there first.",
  model_cannot_answer: "That model cannot answer questions (it only makes embeddings): pick another.",
  context_too_large: "That model cannot read that much: choose a smaller context window.",
  runner_request_not_found: "That request was already answered.",
  edit_busy: "A change of this container's settings is already on its way: wait for it to end.",
  trusted_proxies_from_environment: `The .env names the trusted proxies in ${ENV_TRUSTED_PROXY_ADDRESSES}, so they can only be changed there.`,
  trusted_proxy_invalid: `Each one must be an address, or a range no wider than /${TRUSTED_PROXY_WIDEST_PREFIX.ipv4} (IPv6: /${TRUSTED_PROXY_WIDEST_PREFIX.ipv6}), and at most ${TRUSTED_PROXY_MAXIMUM_ENTRIES} of them.`,
  publisher_key_invalid:
    "That does not read as a public key. Paste the public half of the signing key, as it was given.",
  publisher_name_taken: "A publisher by that name is already trusted.",
  publisher_not_found: "No publisher by that name is trusted.",
  publisher_in_use: "A rule requires this publisher. Remove that rule first.",
  publisher_needed: "Trust a publisher first: a rule with no key to open a signature with would refuse every update.",
  trust_scope_taken: "A rule for that registry and repository is already set up.",
  trust_rule_not_found: "That rule is no longer set up.",
  trust_rules_full: "There are as many rules as Autoheal keeps. Remove one first.",
  availability_name_taken: "A group by that name is already set up.",
  availability_group_not_found: "That group is no longer set up.",
  availability_groups_full: "There are as many groups as Autoheal keeps. Remove one first.",
  availability_gate:
    "This would leave an availability group with less serving than it needs. Its replicas are on the Fleet page.",
  availability_changed:
    "An availability group this touches has changed since it was reviewed, or was not part of its review. Review it again.",
  runner_update_not_here:
    "Only a runner container on its own host is updated from here. This machine updates with Autoheal itself, and a host reached over SSH already runs Autoheal's own code.",
  registry_scope_taken: "A credential for that registry and repository is already set up. Replace that one instead.",
  registry_credential_not_found: "That credential is no longer set up.",
  registry_repository_needed: "Give a repository to try it against: this credential covers the whole registry.",
  registry_repository_out_of_scope: "That repository is outside what this credential covers.",
  registry_credential_sealed:
    "This credential was sealed with another backup passphrase, so it cannot be read. Give it again.",
  integration_token_required: "Give its token: a token is needed, and a changed address needs it again.",
  integration_address_credentials:
    "Leave the user name and password out of the address: a token goes in its own field, and is never shown again.",
  integration_not_set: "Set it up first.",
  assistant_not_tested: "Answer a test question first.",
  host_packages_not_allowed:
    "This host does not allow that: HOST_PACKAGES=check lets you do it from here, and apply lets Autoheal do it by itself.",
  host_packages_unsupported: "Autoheal cannot reach this host's packages: see why under OS updates.",
  package_unsafe: "Check host packages and resolve any dpkg problems before continuing.",
  host_packages_busy: "A package job is already on its way to this host, or running there.",
  packages_not_offered: "Check again first: that is not what the host's last check offered.",
  reboot_not_confirmed:
    "Not rebooted: this host does not say now that it needs it. Its next check shows whether it still does; Reboot on its page works either way.",
  control_locked:
    "That tick is fixed: the host's .env protects the container, an update keeps it aside, its label turns updates off, or it is a database.",
  volume_not_found:
    "That volume holds Autoheal's own records, or is gone already: the list follows the host's next report.",
  volume_name_taken: "A volume with that name is already on this host.",
  network_not_found: "That network is Docker's own, or gone already: the list follows the host's next report.",
  network_name_taken: "A network with that name is already on this host.",
  image_not_found: "That image is in use again, or gone already: the list follows the host's next report.",
  passkeys_unavailable: "Passkeys need this dashboard at a name, not an IP address.",
  passkey_refused:
    "That passkey isn't one this dashboard knows, or its answer didn't check out. Try again, or use your password.",
  passkey_not_added: "The browser's answer didn't check out, so nothing was added. Try again.",
  passkey_not_found: "That passkey is gone already.",
  passkey_limit: "That's as many passkeys as one account can have: remove one first.",
  internal_error: "Something went wrong on the control plane.",
};
