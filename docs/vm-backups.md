# Backups of virtual machines

A backup of a machine goes into the same encrypted restic repository as the other backups. This page says what happens while
a backup runs, how much room it needs, and how to get a machine back without neod.

## What a backup of a running machine does

1. neod takes a disk-only external snapshot. The machine keeps running: what it writes from now on goes into a small working
   layer next to each disk (`<disk>.neo-bk-<id>.qcow2` in the VM pool), and the disk files stay as they are.
2. It reads the frozen disk files where they lie and sends them to the repository, one restic snapshot per disk. A last small
   snapshot holds the definition, the manifest with the checksum of every disk, and the UEFI and TPM state.
3. It merges the working layers back into the disks and deletes them.

No copy of a disk is made on the server. A disk that arrives shorter or different than it was read is not kept.

A stopped machine is read the same way, without a working layer. neod does not start it while the backup reads it.

The copy is crash-consistent, like pulling the plug: unsaved data in the guest's memory is not in it, and the file system may
be checked at the next boot. The guest is not frozen.

## Room needed

Only the working layers take room, for what the machine writes during the backup. neod plans for 5 % of the size of the
machine's disks, at least 2 GiB, and asks the VM pool for twice that (the layers, and merging them back). While the disks are
read, neod looks at the pool every few seconds. When the free room gets close to what merging needs (1 GiB plus what the
layers hold), it stops the backup and merges at once.

The staging folder of neod holds only the small last snapshot (about 0.3 GiB must be free).

## When neod copies the disks first instead

Some machines cannot be read in place. Their backup copies each disk on the server first, which needs about as much free room
as the disks take. The run's history says "Copied the old way" and why. This happens for:

- a machine on a second box (its disks are copied there and sent over),
- a running machine with snapshots of its own,
- a disk that is not a qcow2 image in neod's machine storage (a raw disk, a disk on a NAS share or another path, a disk that
  sits on a base image),
- a paused machine,
- a machine an auto-update holds a safety snapshot of,
- a few rarer cases (a shareable disk, a definition that differs for the next start), named in the history.

Without a repository, a backup is a plain folder on a NAS share, and the disks are always copied first.

## If something goes wrong

A backup that fails, is cancelled or is cut off by a restart or power loss is not listed as a backup. If the machine is
still on its working layer, neod merges it when it starts again and then every hour. Nothing the machine wrote is thrown away.
While a merge is not possible, Home says "neod could not merge the backup layer of <machine>", and new backups, moves, exports
and restores of that machine wait.

Do not delete a `.neo-bk-` file yourself while the machine's definition names it: it holds what the machine wrote.

## Restoring with neod

Open **Backups**, pick the machine and a backup, and choose **Restore** (as a new machine or over the machine). Every disk goes
from the repository straight into a new volume in the VM pool, so only the pool needs room. Size and checksum of each disk are
compared with the manifest before anything is defined. **Verify** reads every disk back and compares it without writing it.

## Restoring without neod

You need the repository and its password. Set `IMAGE`, `REPO`, `RUN` and `RESTIC_PASSWORD` as in
[Restoring without neod](backups-disaster-recovery.md#restoring-without-neod), in one shell.

```sh
# every backup of every machine has a few snapshots with one tag backup:<id>
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock snapshots --tag part:head
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock snapshots --tag backup:<id>

# the manifest and the definition: in the snapshot tagged part:head, below /vm
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock dump <head> /vm/manifest.json
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock dump <head> /vm/domain.xml > domain.xml

# one disk: the snapshot tagged part:disk and disk:vda (the manifest names it too)
eval $RUN -v $REPO:/repo:ro "$IMAGE" -r /repo --no-lock dump <part> /vda.qcow2 > vda.qcow2
sha256sum vda.qcow2        # must be the sha256 of that disk in the manifest
unset RESTIC_PASSWORD
```

Copy each disk into the machine pool (`/var/lib/libvirt/images/neo-vms/`), point the `<source>` of each disk in `domain.xml` at
it and run `sudo virsh define domain.xml`. UEFI and TPM files that end in `.enc` are sealed with neod's key and only neod can
open them; without them the machine gets fresh UEFI variables and an empty TPM.

A backup that was copied the old way has all of this, disks included, in one snapshot below `/vm`: restore it with
`restore <snapshot> --target /restore` as in the page linked above.
