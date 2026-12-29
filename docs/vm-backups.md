# Backups of virtual machines

A backup of a machine goes into the same encrypted restic repository as the other backups. This page says what happens while
a backup runs, how much room it needs, and how to get a machine back without neod.

## What a backup of a running machine does

1. neod takes a disk-only external snapshot. The machine keeps running: what it writes from now on goes into a small working
   layer next to each disk (`<disk>.neo-bk-<id>.qcow2` in the VM pool), and the disk files stay as they are.
2. It reads the frozen disk files where they lie and sends them to the repository, one restic snapshot per disk. A last small
   snapshot holds the definition, the manifest with the checksum of every disk, and the UEFI and TPM state.
   neod reads that state at libvirt's usual places only: where the definition names another file (made or renamed by hand), the
   backup is made without it and the job's log says so.
3. It merges the working layers back into the disks and deletes them.

No copy of a disk is made. A disk that arrives shorter or different than it was read is not kept.

A machine on a [second box](second-box.md#backing-up-and-restoring-machines-of-the-second-box) is backed up the same way: the
working layers are made and merged on the box it runs on, and the disks are read there and sent to the first box, which puts
them into the repository.

A stopped machine is read the same way, without a working layer. neod does not start it while the backup reads it.

The copy is crash-consistent, like pulling the plug: unsaved data in the guest's memory is not in it, and the file system may
be checked at the next boot. The guest is not frozen.

## Room needed

Only the working layers take room, for what the machine writes during the backup. neod plans for 5 % of the size of the
machine's disks, at least 2 GiB, and asks the VM pool for twice that (the layers, and merging them back). This counts the
size of the disks, not what is used on them, so a large and mostly empty disk can be refused for room: a 2 TiB disk asks for
about 205 GiB free. While the disks are read, neod looks at the pool every few seconds. When the free room gets close to
what merging needs (1 GiB plus what the layers hold), it stops the backup and merges at once.

The room is asked for on the computer the machine runs on. A second box is asked for 1 GiB more, and watches its pool itself.

The staging folder of neod holds only the small last snapshot (about 0.3 GiB must be free).

When the share stops answering and no data moves for 15 minutes, neod gives up: it merges the layers and the backup fails.

## When neod copies the disks first instead

Some machines cannot be read in place. Their backup copies each disk first, which needs about as much free room as the disks
take: on this server, or for a running machine of a second box on that box (and then on this server). The run's history says
"Copied the old way" and why. This happens for:

- a running machine with snapshots of its own,
- a disk in neod's machine storage that is not a qcow2 image (a raw disk),
- a running machine with a disk that sits on a base image or keeps its data in a second file (a stopped one is not backed
  up: a copy of that file alone could not be restored),
- a paused machine,
- a machine an auto-update holds a safety snapshot of,
- a few rarer cases (a shareable disk, a definition that differs for the next start), named in the history.

Without a repository, a backup is a plain folder on a NAS share, and the disks are always copied first. Such a backup carries
no "Copied the old way" note: it never reads in place.

A disk outside neod's machine storage (on a NAS share, on another drive or at another path) cannot be backed up either way.
The backup is refused before anything starts and names the disk: bring it in with **Move disk** on the machine's Hardware tab, or
leave the disk out of the backup. A disk on a data disk that neod set up is backed up like one on the system disk (see "Machine disks
on a data disk" in [disk.md](disk.md)).

## If something goes wrong

A backup that fails, is cancelled or is cut off by a restart or power loss is not listed as a backup. If the machine is
still on its working layer, neod merges it when it starts again and then every hour. When this computer is restarted or switched
off during a backup, it first merges the layer: that can take up to 15 minutes, and the machines are shut down
after it. A machine that was off is started paused for that (nothing in it runs) and turned off again. For a machine of a second
box, that box usually merges by itself; what it could not, neod merges when the box is connected. See [second box](second-box.md#backing-up-and-restoring-machines-of-the-second-box).

neod removes a layer only when libvirt says that no machine uses it and no snapshot call can still be running for it. A
layer that no machine uses is removed only if nothing was ever written into it, and only after it stayed unused for an hour.
One that holds data is kept, and Home says "A backup layer no machine uses holds data". It holds what was written during a
backup. Often it is a copy that was merged already (neod was stopped before it removed the file, or libvirt could not say
what another machine uses), but neod cannot tell, so **do not delete it**. Do not merge it by hand either: once the disk
under it has been used again, merging it damages that disk. If something you made while that backup ran is missing, shut down
the machine whose disk the file name starts with, so that its disk changes no further, and get help before you do anything
with the file. While a machine has a disk file that neod cannot follow to its end (one in no libvirt storage pool, or one that
is gone), neod removes no layer: any of them could lie under it. Home names the machine.
When libvirt cannot say which layers were left behind, Home says "neod cannot look for backup layers that were left behind".

Do not take or delete snapshots of a machine by hand while it is being backed up. neod does not merge a layer that such a
snapshot depends on, and Home says why. In neod's Terminal (a plain `virsh` there sees no machine), with the snapshot's name
from `sudo virsh -c qemu:///system snapshot-list <machine>`:

- A snapshot inside the layer (`virsh snapshot-create-as` without `--disk-only`): delete it with
  `sudo virsh -c qemu:///system snapshot-delete <machine> <snapshot>`. What it held is then gone.
- A snapshot in a file of its own (`--disk-only`): start the machine if it is off. Merge your file on each disk that has one,
  `sudo virsh -c qemu:///system blockcommit <machine> <disk> --shallow --active --pivot --wait`, then take the snapshot off
  the list with `sudo virsh -c qemu:///system snapshot-delete <machine> <snapshot> --metadata`.

neod then merges its layer within an hour. A layer that was merged by hand while the backup read the disks, also the layer of
one disk only, makes the backup fail.

While a merge is not possible, Home says "neod could not merge the backup layer of <machine>", and new backups, moves,
exports and restores of that machine wait. So does deleting the machine while keeping its disks, because what it wrote since
the backup is only in the layer. Deleting it together with its disks works.

Do not delete a `.neo-bk-` file yourself while a machine's definition names it: it holds what the machine wrote.

## Going back to an older neod

Finish or cancel running VM backups first. An older neod cannot restore or verify a backup made this way, deletes only its
last small snapshot when you delete the backup (the disk snapshots stay, and Home says they have no entry), and does not
merge a working layer that was left behind.

## Restoring with neod

Open **Backups**, pick the machine and a backup, and choose **Restore** (as a new machine or over the machine). Every disk goes
from the repository straight into a new volume in the VM pool, so only the pool needs room. Size and checksum of each disk are
compared with the manifest before anything is defined. When you restore as a new machine and the first one is still there, tick
that, and the new one gets a name, a machine ID and SSH keys of its own
([more](images-and-ready-systems.md#copies-and-their-identity)). **Verify** reads every disk back and compares it without writing it.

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
