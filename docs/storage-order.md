# Storage order: yours, apps, neod

Every stored thing in neod belongs to one of three kinds and lives where the rule says. This page is the rule, the setting behind
it and the code that reads it. (The one-time move that brings an existing host into this order, and the screens, are described in
their own pages as they land.)

## The three kinds

| Kind | What it is | Where it lives | Owner |
|---|---|---|---|
| **yours** | your files | the login user's home folder, the **Home share** on the NAS | the login user |
| **apps** | what Docker stacks and built apps keep | `/srv/stacks/<stack>`, Docker volumes, `<neo share>/<box>/docker/<stack>` | the app, or `neo` |
| **neod** | what neod itself needs | `/var/lib/neo`, `/var/lib/libvirt`, `/opt/neo`, `/etc/neo`, `<neo share>/<box>/{backups,machines,images}` | `neo` or root |

A new feature says which kind its data is, and puts it there.

**Fixed paths are never moved.** The installer, the root helper, `verify.sh` and the self-update expect `/opt/neo` (with
`releases` and `current`), `/var/lib/neo` (with `neo.db`, `secret.key`, `jobs/`), `/etc/neo`, `/var/lib/neo-update`,
`/var/lib/libvirt`, `/srv/stacks`, `/var/lib/neonotesnas`, `/run/neo-*`, `/media/neo` and the `/mnt/neo/<name>` mount points
where they are. Large media (`movies`) stays a share of its own.

## Two roles for NAS shares, and the box folder

Two NAS shares can have a role. A share has at most one, and the same share cannot have both:

- **neod's share** (display name suggestion "neo"): below it each box has its own folder, `<box>/docker`, `<box>/backups`,
  `<box>/machines`, `<box>/images`.
- **Home share** (display name suggestion "Personal"): common to all boxes, the login user's files on the NAS.

Mount names (`nas`, `private`, `movies`) never change; a share can also have a **display name** (1 to 40 characters).

The **box folder** is the folder of one box below neod's share. This host's folder is made from the host name
(`Neo-Host.local` becomes `neo-host-local`; letters, digits and `-`, at most 31 characters, `box` when nothing is left) and is
stored with the first save of the layout. A box that is renamed keeps its folder. Another box gets its folder once, when it is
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
  `backup.defaults`, `nas` (ISO folders), `notes.storage`, `apps.root`, `apps.offload`, `backups.takeout`; the tables `nas_mount`,
  `backup_schedule`, `vm_backup`, `backup_item` (iCloud, machine, host folders, stack binds), `stack_mount`, `image_project`;
  the compose file and `.env` of every inline stack; the disks of the machines. A place that cannot be read or understood is
  reported with `unreadable: true`, never skipped.
- `usedFolders` groups them by folder with the users of each, adds the fixed system folders (`fixed: true`), the legacy
  `/srv/data`, `/srv/icloud`, `/srv/takeout` when they exist, the home folder and the folders of the two roles, the size from the
  last space scan (and its date) and whether a backup covers the folder (`yes`, `no`, `partly`, `unknown`).
- The tRPC routes: `storage.layout.get`, `storage.layout.defaults`, `storage.layout.set` (critical) and `storage.where.list`.

`vm_backup.target_kind` and `backups.items.defaults` hold no path and are not read.

## Move… (managed folders)

`apps/server/src/storage/move-folder.ts` is the generic part of a move that iCloud (and the Google Photos import and the one-time move tool after it) share: `planMove` (the refusals above, the sizes, one rename or a copy), `runMove` / `setAside` / `putBack` (a container as the target's owner, journal per file, `_old-` beside the old folder), `fingerprint` / `samePlace` (a folder moved in the NAS panel), `suggestPanel` and the settings `storage.nasPanels` (which NFS server has a panel) and `storage.old` (the old folders that are kept). The worker is `apps/server/icloud/move.py`. See `docs/icloud-backup.md` for what the owner sees.

## Constants

`packages/shared/src/storage-layout.ts` holds the rule's values: the three folders neod makes in a home folder (`Documents`,
`Downloads`, `Pictures`, only when missing), neod's own `~/.neo/{deploy,logs,uploads}`, the prefix `_old-` and the 14 days an old
folder is kept, the last 3 deployments kept in `~/.neo/deploy`, and the 30 days logs are kept.
