# Backing up other servers: what a copy tolerates

A backup of a server (folders, a compose project, a container) copies the files with rsync over SSH into a mirror on this host, then
makes a snapshot of the mirror. rsync reports a problem with a file as exit code 23; one such file must not cost the whole backup.

**Tolerated** (the run succeeds, with warnings, and the snapshot is made): rsync exit code 23 where every line it printed is a known
complaint about a single FILE below one of the item's folders, with a reason that is about that file: not allowed (13), I/O error
(5), temporarily unavailable or busy (11, 16), or gone (2). The lines are `send_files failed to open`, `read errors mapping` (for
example a live SQLite file on a network mount), `link_stat` and `readlink_stat` of a file, a file that vanished, and a file whose copy
rsync could not verify and so left at its previous content (`failed verification -- update discarded`). Also, as before, a bind mount
(and Coolify's `/artifacts/<id>` deployment folder) that is not on the server any more.

The run's note names the count and up to ten paths and says that the previous copy of them, if any, is kept (the mirror keeps the old
content of a skipped file). **Files deleted on the server stay in the backup until a run without skipped files**: rsync stops deleting
from the mirror in a run that had read errors. Home shows a warning "Backup of ...: N files were not copied" until a run without
skipped files. SQLite's `*-shm` files are never copied at all (a folder named `*-shm` is left out with its content too).

**Still a failure**: any other exit code (a broken connection, a timeout); ssh, sudo or "rsync is not installed" problems; a folder
that cannot be opened or listed (`opendir`, `readdir`) or a complaint about a path that is a folder, because a whole subtree would be
missing; a folder that is itself unreadable or missing (only bind mounts may be gone); a reason that is not about one file (a mount
that dropped: "Transport endpoint is not connected", "Stale file handle"); any line neod does not know; a copy in which every file was
skipped, or one without rsync's statistics; and more than 200 skipped paths in one run (a mount or rights problem: the message keeps
the usual hint).

**Coolify's own folder of an app**: the scan looks for `/data/coolify/applications/<id>` (then `services/<id>`) with the same
elevation a backup copy uses (root, or sudo when the SSH user may). Without root or sudo, a folder that is not found is not known to be
gone: a saved item keeps its setting, and every scan looks again.

## Volumes and containers whose names change

A volume Docker names itself (64 hex characters: a `VOLUME` of an image, a compose volume without a name) is **new at every
redeploy**, with a new name. neod tells such a volume by the **compose service and the path inside the container** (a container that
Compose did not start: the path), not by its name. The page "What is included" shows it as "Unnamed volume of <service>, <path>",
with the long name small below.

Every backup and every daily scan compares what the item lists with what the server has:

- An unnamed volume that has a new name is followed: the item takes the new name, keeps your on/off choice, and the run says so.
  During a rolling update the old and the new container are both there; both volumes are copied, and the old one leaves the list
  with the next backup. The copy of a replaced volume stays in the mirror until a backup of the new one is in the repository.
  The new volume is copied whole once, so for that run the mirror needs room for both.
- A **volume or bind mount the app got since** is added, switched on, and marked as new. Switch it off if you do not want it.
- A **named volume that is gone**, or an unnamed one with nothing at its place any more, does not stop the backup: the rest is
  copied, its last copy stays in the backups, the item shows **Incomplete** and Home says which part cannot be copied, until you
  switch it off (or it is back and a backup has taken it). When nothing that is switched on is left, the backup fails.
- An item saved by a release **before** this one does not know the places. Where its unnamed volumes are already gone at the
  first backup or scan, and the app has **as many** unknown unnamed volumes as there are gone ones, the old ones are taken off the
  list and the new ones put on it, switched on; the run and the item say so. If one of the gone ones was switched off, neod cannot
  tell which new one took its place: all are included and named. When the numbers differ, or later than that first look, nothing is
  guessed: the old ones stay on the list as missing, the new ones are included.
- A container that **Coolify deployed again under a new name** (`<id>-<12 digits>`) is followed the same way, its database dump
  with it. While two of them run, the backup is skipped with that sentence.

**Incomplete** also means that the newest backup does not hold something that is switched on: a volume or folder that is new,
switched on, followed to a new name or back again. A scan can put an item into this state; only a backup, or switching that part off, takes it out. More
volumes or bind mounts than an item holds (100 of each) count as missing too.
The same holds for a folder of a "Folders" item that was picked since the last backup. After a release that was rolled back has
backed an item up, neod does not know what that backup holds: the item reads **Incomplete** until the next one. A volume or bind
mount that is switched off and gone from the server can be taken off the list with **Remove**.

**Restoring** an older backup: an unnamed volume goes into the volume that has its service and path **now**, never into a folder no
volume of the app uses. When that is not certain (no volume at that place, more than one, or a backup so old that neod never learned
where the volume was), an in-place restore is refused and nothing is changed; a restore as a copy puts that volume into the restore
area of this host (`/var/lib/neo/restored`) instead, and the result says so. The files there belong to neod, not to their owners
on the server. They are moved out of the folder the backup is unpacked in; if the restore area is on another disk they are copied,
after a check that there is room.

The places are kept in neod's database beside the item and in a small file of each snapshot; the item's settings keep the form the
release before reads.
