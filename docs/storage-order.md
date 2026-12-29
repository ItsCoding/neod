# Storage order: yours, apps, neod

Every stored thing in neod belongs to one of three kinds and lives where the rule says. This page is the rule, the setting behind
it and the code that reads it. (The one-time move that brings an existing host into this order, and the screens, are described in
their own pages as they land.)

## The three kinds

| Kind | What it is | Where it lives | Owner |
|---|---|---|---|
| **yours** | your files | the login user's home folder, the **Home share** on the NAS | the login user |
| **apps** | what Docker stacks and built apps keep | `/srv/stacks/<stack>`, Docker volumes, `/srv/disks/<disk>/neod/apps/<stack>` (volumes and folders of apps that lie on a data disk, see [stack-data.md](stack-data.md)), `<neo share>/<box>/docker/<stack>` | the app, or `neo` |
| **neod** | what neod itself needs | `/var/lib/neo`, `/var/lib/libvirt` (with `neo-firmware`: kept UEFI and TPM files, root only; the image library also holds `neo-seed-<machine>.iso`, the CD of a machine's first start, which goes with the machine), `/srv/disks/<disk>/neod/machines` (the disks of machines that lie on a data disk), `/srv/disks/<disk>/neod/drop` (Drop's files when they are kept there), `/opt/neo`, `/etc/neo`, `<neo share>/<box>/{backups,machines,images,memory}`, `<notes share>/neo-notes` (Notes: attachments and the backup copies of pages, versions and databases; in the database also the list of which page names what, which is made from the pages and can be made again) | `neo` or root |

A new feature says which kind its data is, and puts it there.

On a data disk (`/srv/disks/<disk>`, docs/disk.md) everything outside the folder `neod` is **yours**, whatever put it there. An app of yours may
use a folder of the disk, but not the whole disk, the folder `neod` or the marker `.neod-disk`; Files does not open the folder `neod`.

Docker's own store (images, layers, build cache) is kind **apps**. It is `/var/lib/containerd`, or `/srv/disks/<disk>/neod/docker` when the owner
moved it to a data disk (docs/disk.md); the path Docker uses stays the same. It is in no backup: images come from their registries, and
the containers from the files of their stacks.

Memory (the stored Claude Code sessions) is kind **neod**: `/var/lib/neo/memory/`, or `<neo share>/<box>/memory` when it was
moved to the NAS, always sealed with one key per project. neod writes the NAS folder only through the bind the root helper
makes of it onto `/var/lib/neomemorynas` (`memory.bind.start` / `memory.bind.stop`, like the Notes folder), and the files are
moved by the job `memory.move`. Beside the raw folder are `/var/lib/neo/memory-deletions/` (the ids of what was deleted, so a
restored backup does not bring it back, and in `state.json` where the conversations are and what of a restore is still open),
`memory-index/` and `memory-model/` (the search index and its model, both can be made again); none of the three is backed up.
`/var/lib/neo/memory-pending/` holds the sealed text of "Only facts" sessions while it waits for its facts, one day at the
most; it is kind **neod**, stays on neod's own disk and is **never in a backup**. Facts themselves are rows of the database.
`/var/lib/neo/memory-restored/` is where a restore leaves the backup's copy of the conversations, until neod has taken what
is missing from it; it is emptied then and is not backed up either. The installer makes that folder, and neod when it is gone. "Export everything" is made while it is downloaded and leaves no file on neod.

"Agent files", the folder the owner, the Assistant and Claude Code share, is kind **yours**: `~/Agent files` of the login user,
with what an agent or the Memory app deleted in `~/Agent files/.trash` for 30 days (deleting in Files is final). neod reaches it
only as that user, through the file service. It is **not** part of neod's own backup: a folder backup of yours holds it when its
paths cover it, and the page in Memory says whether one does. `neo.db` keeps only who last wrote each file under its name.

**Fixed paths are never moved.** The installer, the root helper, `verify.sh` and the self-update expect `/opt/neo` (with
`releases` and `current`), `/var/lib/neo` (with `neo.db`, `secret.key`, `jobs/`), `/etc/neo`, `/var/lib/neo-update`,
`/var/lib/libvirt`, `/srv/stacks`, `/var/lib/neonotesnas`, `/var/lib/neomemorynas`, `/run/neo-*`, `/media/neo` and the `/mnt/neo/<name>` mount points
where they are. Large media (`movies`) stays a share of its own.

## Two roles for NAS shares, and the box folder

Two NAS shares can have a role. A share has at most one, and the same share cannot have both:

- **neod's share** (display name suggestion "neo"): below it each box has its own folder, `<box>/docker`, `<box>/backups`,
  `<box>/machines`, `<box>/images`, `<box>/memory`.
- **Home share** (display name suggestion "Personal"): common to all boxes, the login user's files on the NAS.

Mount names (`nas`, `private`, `movies`) never change; a share can also have a **display name** (1 to 40 characters).

The **box folder** is the folder of one box below neod's share. This host's folder is made from the host name
(`Neo-Host.local` becomes `neo-host-local`; letters, digits and `-`, at most 31 characters, `box` when nothing is left) and is
stored with the first save of the layout, or when this server is renamed (Settings > Date, time & name): the folder keeps the
name it had. A box that is renamed keeps its folder. Another box gets its folder once, when it is
adopted (`assignBoxFolder`), and no two boxes share one.

## The setting `storage.layout`

One `setting` row (no table, no migration):

```json
{ "v": 1, "neoShare": "nas", "homeShare": "private",
  "labels": { "nas": "neo", "private": "Personal" },
  "boxFolders": { "local": "neo-host", "box-0a1b2c3d": "second" } }
```

- Without the row there are no roles and **nothing changes**: new backups still default to `neo-backups/vms` and
  `neo-backups/docker`, and `neo backups restore-self` still looks in `neo-backups/docker`.
- Removing a share (Disk › NAS shares) clears its role and display name.
- Saving the layout (`storage.layout.set`) is a **critical** call: it asks for the password again. It refuses a share that does not
  exist, one share in both roles and a box folder that is not a plain name; the row is left as it was.
- Stored targets (a backup that already has its folder) are never changed by the layout.

## Defaults it changes

With a neod's share and a folder for the box:

- a new VM backup target starts as `<box>/backups/vms` on neod's share, a new Docker backup target as `<box>/backups/docker`
  (`storage.layout.defaults` returns both; the Backups app uses it);
- `sudo neo backups restore-self` without `--folder` looks for the repository in `<box>/backups/docker` of this neod's layout,
  then in `neo-backups/docker`, then (on a fresh install, which has no layout) for a single `<box>/backups/docker` at the top
  of the share. Several boxes' repositories on one share are listed and `--folder` is asked for.

## Where things are (the registry)

`apps/server/src/storage/where.ts` answers "who uses which folder, and where is that path written":

- `pathRefs` reads every place a share path, a `/srv` path or a home path is stored: the settings `backups.docker`,
  `backup.defaults`, `nas` (ISO folders), `notes.storage`, `memory.raw`, `apps.root`, `apps.offload`, `backups.takeout`,
  `drop.settings`; the tables `nas_mount`, `backup_schedule`, `vm_backup`, `backup_item` (iCloud, host folders; the kind is the
  column of the row, the config does not hold it), `stack_mount`, `image_project`;
  the compose file and `.env` of every inline stack; the disks of the machines. A place that cannot be read or understood is
  reported with `unreadable: true`, never skipped.
- `usedFolders` groups them by folder with the users of each, adds the fixed system folders (`fixed: true`), the legacy
  `/srv/data`, `/srv/icloud`, `/srv/takeout` when they exist, the home folder and the folders of the two roles, the size from the
  last space scan (and its date) and whether a backup that is switched on holds the folder. `yes` only when nothing at or below
  it is left out: a folder backup without excludes and with none of neod's own folders below it, or, for `/srv/stacks`, the
  backup of neod. `partly` when some of it is left out, `no` when all of it is (without a repository only machines
  are backed up), `unknown` when no backup item says anything about it. A drive mounted by hand below a backed-up folder is not in the backup and not seen here.
- The tRPC routes: `storage.layout.get`, `storage.layout.defaults`, `storage.layout.set` (critical) and `storage.where.list`.

`vm_backup.target_kind` and `backups.items.defaults` hold no path and are not read.

## Move… (managed folders)

`apps/server/src/storage/move-folder.ts` is the generic part of a move that iCloud (and the Google Photos import and the one-time move tool after it) share: `planMove` (the refusals above, the sizes, one rename or a copy), `runMove` / `setAside` / `putBack` (a container as the target's owner, journal per file, `_old-` beside the old folder), `fingerprint` / `samePlace` (a folder moved in the NAS panel), `suggestPanel` and the settings `storage.nasPanels` (which NFS server has a panel) and `storage.old` (the old folders that are kept). The worker is `apps/server/icloud/move.py`. See `docs/icloud-backup.md` for what the owner sees.

## Home binds for stacks (the owner's files)

A stack may bind a **subfolder of the login user's home folder** (`~/Pictures`, `~/Documents/scans`): from the compose file
(the App Store's "Your files (home folder)") and from a folder added to the stack in the panel. Never the home folder itself,
never a path with a dot segment (`.ssh`, `.config`, `.neo`, also below an allowed folder), never another user's home, never a
path that is or lies below a link (a link inside the home that points back into it counts too).

- neod cannot see `/home` (`ProtectHome=yes`, and the job units neither), so it never resolves or `realpath`s a path there in
  its own process. `apps/server/src/stacks/home-binds.ts` (`HomeBinds`) asks `HomeTargets.check`, which goes through the file
  helper that runs as the login user, and adds the dot rule (`HomeTargets.check` lets neod's own `~/.neo` pass; a stack never
  gets it). The text is judged after `..` is resolved. The mock host's home is `/`: that is no home folder, so nothing is judged.
- The deploy job cannot ask, so the server does, before the job starts (`StackService.homeFor`): it checks the stack's compose
  file (the same `compose config` the editor's check uses) and its panel mounts and hands the verdicts to the job
  (`StackDeployParams.home`). The job refuses a home path that has no verdict, a refused one, and, as `create_host_path` is
  off, a folder that is not there. A **git stack** brings its compose file with the checkout inside the job, so its home paths
  have no verdict there and are refused; use a panel mount, or an inline stack. When the file helper does not answer, no home
  folder is known (`StackDeployParams.homeDown`): the job then refuses every path of the stack in `/home` (the home itself and
  dot folders included, panel mounts too) and goes on as before for a stack with none.
- Every home bind is a finding: "uses your home folder: `<path>`" (risk code `bind_outside_roots`, the path as its detail),
  acknowledged like any other. The override writes the bind with `create_host_path: false`.
- The App Store location `home` ("Your files (home folder)") is offered first; `local` (`/srv/data`) only while that folder
  exists. A folder below the home is made through `HomeTargets.prepare` as the login user, never given to the app's user and
  never removed again by neod. Immich's stack in the iCloud move (`docs/icloud-backup.md`) takes a Photos folder in the home
  with the same rules.
- Not changed: a stack's own **project** folder cannot be in the home (`stacks/paths.ts` still refuses it), and the folder
  picker of the panel does not browse `/home`. Backups of a stack's binds do not take a home folder: neod's own process cannot read `/home` (`ProtectHome`), and the stack's bind list says so.

## Constants

`packages/shared/src/storage-layout.ts` holds the rule's values: the three folders neod makes in a home folder (`Documents`,
`Downloads`, `Pictures`, only when missing), neod's own `~/.neo/{deploy,logs,uploads}`, the prefix `_old-` and the 14 days an old
folder is kept, the last 3 deployments kept in `~/.neo/deploy`, and the 30 days logs are kept.
