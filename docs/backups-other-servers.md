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
