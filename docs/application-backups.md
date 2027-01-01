# Application data backups

An application backup plan copies one application's Docker volumes, encrypted, when you ask or every few hours, and can put them back. It is a coordinated file backup, not a database dump, and it is separate from the dashboard's own database backup. Plans are in **Settings → Backups**, under **Application backup plans**, for admins.

A plan's host must be enrolled and heard from in the last few minutes, and its runner must report that it does application backups. Each backup is encrypted with a key of its own, which the dashboard keeps encrypted with the backup passphrase.

## What a plan covers

A plan names one container. Before every run, the host's runner finds every container that shares data with it, then every container that shares data with those: the writer group. A run stops, copies and starts the whole group, and refuses one that does not fit:

- At most 64 containers and 16 data mounts.
- Local Docker volumes only, with no driver options. Bind mounts, remote volumes and plugin volumes are refused: nothing could show that the group alone writes to them. **Create application plan** also asks you to confirm that no host process or outside export writes to them.
- Each container's stop timeout at most 30 seconds, and the running ones' at most five minutes together.
- At most 32 MiB of data and 100,000 files and folders per backup, both counted across all its volumes together (each volume's own folder counts as one). A backup made when the count was each volume's alone still restores. Sockets, pipes, device files and a volume whose root is a symbolic link are refused, and so is a hard link shared with a file outside its volume.
- A protected container in the group refuses every run, and a host in dry-run refuses captures and restores.

A dashboard holds at most 32 plans and 512 MiB of application backups. A capture or a restore that could pass that is refused.

**Optional SQLite mount target** and **SQLite file within that mount** name one SQLite file: drills and restores run SQLite's own `integrity_check` on it, read-only. No other command, and no SQL, can be given.

## Capturing

**Capture application backup** takes one now; **Repeat every** so many hours (at least one) takes them on a schedule, and blank means only when asked. A capture turns off each container's restart policy, stops the running ones, and requires each to exit cleanly (exit code 0, not killed for memory). It checks that the group is still the same, then copies the volumes, and refuses the backup if any file changed meanwhile. Then it puts the restart policies back and starts the containers that were running. A schedule therefore means downtime.

The copy keeps numeric owners, permissions, timestamps, hard links, symbolic links, ACLs and extended attributes. It is made by a short-lived helper container from the runner's own image, with no network, a read-only root and 128 MiB of memory. Every default capability is dropped and five are given back, the ones copying files with their owners and permissions needs: `CHOWN`, `DAC_OVERRIDE`, `DAC_READ_SEARCH`, `FOWNER` and `FSETID`. The unencrypted copy only exists in the helper's own memory-backed scratch folder: the helper encrypts the files and their manifest with age before anything leaves the host.

A run that its host's runner has not collected within 15 minutes is not run, and a host runs one application backup task at a time. A scheduled capture is refused while a maintenance window covers a container of the group, and one whose plan was paused or edited since is not run. A run asked for by someone who has lost admin access since is not run either, nor one the dashboard was still preparing when it stopped: it ends when the dashboard starts again, and frees its host.

## Where backups are kept

The dashboard keeps each backup in its `/data` folder, under `application-backups/`: `<id>.age.tar` is the encrypted backup, and `<id>.key.age` its key, encrypted with the backup passphrase. With `OFFBOX_BACKUP_DIRECTORY` set, both are copied there too. A plan made in the dashboard keeps its newest three backups, and one made through the API from one to eight, as each plan shows. An older one is deleted, its copies in the off-box folder too.

To restore, the dashboard needs the backup, its key and the backup passphrase. Keep all three.

## Isolated restore drill

**Run isolated restore drill** checks a backup without touching the application. The dashboard opens the backup's key with the passphrase and hands it to the host's runner, which decrypts the backup into new, temporary volumes. It checks every file's owner, permissions, time, size, links and content against the backup's own record, runs the SQLite check when the plan has one, and removes the temporary volumes. The application keeps running.

A backup that passed says **Isolated integrity drill passed**. Until then it says **Not yet restore-drilled**, and it cannot be restored.

## Restoring

**Review live restore** asks the runner for the writer group as it is now, and lists it: a restore stops every container listed and replaces all the data in their volumes. It goes ahead only if the group is the very one the backup was taken from (the same containers, volumes and mounts), the plan has not changed since, and you approve within a minute of the review, from the same sign-in: **I approve replacing this application's live data**, then **Restore reviewed application data**. After that minute, review again. A review approves one restore.

The restore then:

1. checks the backup again in isolated copies, as a drill does, before stopping anything;
2. turns off every container's restart policy and stops the running ones, each of which must exit cleanly;
3. takes a safety backup of the data as it is;
4. replaces all the data in the covered volumes with the backup's, and checks every file against the backup's record;
5. puts the restart policies back and starts the containers that were running.

Step 3 has to succeed before step 4 touches anything, and it is held to the same limits as any capture: the data as it is now must fit in 32 MiB and 100,000 files and folders. A backup made before those limits were counted this way still restores, but if what is there now is past them the safety backup is refused and the restore stops with the data untouched and the containers started again; bring the live data within the limits, or recover by hand.

Once the restore has succeeded, the safety backup is the plan's newest backup. The runner says what it copied it from, so it can be drilled, reviewed and restored like any other, which puts back the data as it was before the restore. A safety backup whose runner did not say so, as one made before version 1.7.4 did not, is kept and shows **No record of what it was copied from: recover it by hand**: it is offered for no live restore, and it never takes the place of the plan's newest backup that can be restored.

## When a run needs recovery

A restore that stops after the data was touched needs recovery: the group's containers stay stopped with their restart policies off, so nothing starts on half-restored data. So does a capture or a restore after which a container would not start again. Until the run is resumed, Autoheal does not heal the group, the host refuses other actions on it, and no other application task runs on it. A restore's safety backup is kept until then, marked **Retained for recovery**.

A backup is also marked **Retained for recovery** when the dashboard's own database is put back from a backup while a run was open: the files on disk may then be newer than anything the restored database knows of them, so Autoheal keeps them and removes none by itself. Such a backup stays out of the plan's count of backups to keep, and one that never received its data still holds the room that was reserved for it. Once its run is over, and you have looked at the application's live data, **Release** lets it go: it asks first and says what releasing means. A released backup that holds data is a backup like the others and goes when the plan's count is passed; one that never received its data gives its room back at once. While its run still waits to be resumed there is no **Release**: resume the run first. Each release is in the audit log, with who did it.

A run that needs recovery stays in the dashboard's list with its button, however many runs came after it. A restore review only reads, so one whose answer never reaches the dashboard does not need recovery: it ends, and the restore is reviewed again.

**Resume interrupted recovery** finishes a restore: it checks the backup again in isolated copies, replaces the data from it again and starts the containers. For a capture, it only starts the containers again; the backup is not taken again.

The runner records each task's progress in `autoheal-application-state-*` Docker volumes, labelled `autoheal.application-backup.journal`. These hold container names and IDs, never keys, mount sources or file names. It also works in temporary `autoheal-application-artifact-*`, `autoheal-application-download-*` and `autoheal-application-drill-*` volumes, and removes them when done. Do not prune any of these volumes while a task runs or needs recovery.
