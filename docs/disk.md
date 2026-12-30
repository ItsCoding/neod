# Disk app

The Disk app shows what uses the space on the host: a treemap, a sunburst and a sorted list of folders and files, with how
much each grew since an earlier scan and who uses it (a stack, a container, a machine, neod itself). Settings > Storage moved into
it. It only looks; it deletes nothing.

Open it from the Dock (or the phone's app library). It is on every host. Only the NAS shares and Where things are sections need the `settings.storage` feature and the VM reserve section the machines feature; without them those sections are left out.

## Sections

| Section | What it shows |
|---|---|
| Overview | A bar per file system (used, free, percent; amber above 85 %, red above 95 %), when it was last scanned and how that ended, **Scan now**. With a second box a switch chooses the computer ("The disks of a second box" below). |
| Space | The Treemap, Sunburst or List of one scanned disk, folder by folder, of the computer chosen. |
| NAS shares | The NFS shares neod mounts (add, mount, unmount, purposes, browse). Each share has a **role** (neod's share, the Home share, or none) and a **display name** under "Name and role"; the mount name never changes. Was Settings > Storage. |
| Where things are | Every folder neod uses, in three tables by kind (yours, apps, neod): name, path (copyable), size and when it was scanned, what it is for, who uses it, and whether the backup holds it ("yes" only when nothing in it is left out, else "partly" or "no"; a folder no backup item speaks of is "not known"). System folders are marked **Fixed place**: the installer and updates expect them there, so they are not moved. This server's folder on neod's share is shown at the top; its name can be changed only while the folder is empty, and the server refuses the change otherwise. |
| Drives | The physical drives of this server and of an added box: a card each with health, wear, what is written per day and how long it lasts ("Drive health" below), device, bus, size, what may be done with it, a partition bar and a table of partitions, the data disks with what uses them ("Data disks" below), and the mounted NAS shares (read-only). Was Mounts. |
| VM reserve | The share of the machines' pool that is kept free. Was on Settings > Storage. |

The old addresses `/settings/storage` and `/settings/storage/<section>` (also with a query) open the matching page here, so
saved links, layouts and Home items still work. Settings no longer has a Storage section. `/disk/mounts` (the section is now Drives)
redirects to `/disk/drives`.

## Drives

The page asks the root helper's `disk.drives`, which takes no argument and changes nothing: it runs `lsblk` (JSON, fixed columns) and
`pvs` (when LVM is installed) with fixed arguments and reads `/proc/swaps`, the helper's own mount table, `/proc/mdstat` and
`/sys/block/<drive>/holders`. The page reads it every 5 s while it is in front. Each card says what the drive is used for and
whether it can be changed; a drive is **changeable** when it is removable (USB, SD card, hot-plug) or an internal disk that nothing
uses, and **locked** with a sentence otherwise:

| Locked because | Sentence |
|---|---|
| `/`, `/boot`, `/boot/efi`, `/usr`, `/var` or `/etc` is on it (also through LVM, LUKS or RAID) | Holds the system |
| neod's data (`/var/lib/neo`, the encrypted state volume) is on it | Holds neod's own data |
| the machines' disks are on it | Holds the disks of the machines |
| it is one of neod's data disks | A data disk of neod |
| a virtual machine has the drive or a partition of it | A virtual machine uses this disk |
| the machines' disks cannot be read (Unmount and Eject still work) | neod cannot tell which disks the virtual machines use |
| it is a member of ZFS, bcache, Ceph, DRBD, bcachefs, Stratis or a btrfs over several disks | For example: A ZFS disk, alone or part of a pool. Clear it elsewhere first, then neod can use it. |
| a partition is mounted (also a bind mount, or under the NAS folder) | A partition is mounted at /srv |
| swap, an LVM physical volume, a RAID member, an open LUKS container | A partition is used as swap, Part of an LVM volume group, ... |
| the medium is missing, the drive is write protected | There is no medium in this drive, The drive is write protected |
| the root file system is on no listed drive (a container) | neod cannot tell which drive holds the system |

A drive the helper cannot place is locked, never offered. The rule is one pure function (`apps/server/src/helper/drive-eligibility.ts`)
so the operations that change a drive can run it again at the time of the operation. On the mock host `NEO_MOCK_DRIVES=usb` plugs
in a USB stick (add `ext4only` for a host without the exFAT and FAT32 tools, `data` for an empty USB disk, `encrypted` for one whose system is encrypted).
`NEO_MOCK_DATA_DISKS` names a file that is read at every look: a line `disk1 missing` (or `failed`, `read-only`, `wrong`, `errors`, `connecting`,
`unreadable`) puts a data disk into that state, `peek errors` (or `foreign` and the other answers) sets what a look at a drive finds.

### Changing a drive

| Button | Where | What it does |
|---|---|---|
| **Mount** | a partition of a removable drive | Mounts it at `/media/neo/<label>` (the label, else the UUID, made safe and unique) with `nosuid,nodev` (and `errors=remount-ro` on ext2/3/4, so a stick that asks for `errors=panic` in its superblock cannot panic the host), and `uid`/`gid` of neod on FAT and exFAT. It appears in Files under **Drives** while it is mounted. |
| **Open in Files** | a partition neod mounted | Opens its folder. |
| **Unmount** | a partition neod mounted | Unmounts it and removes the folder. Refused while something uses it. |
| **Eject** | a removable drive | Unmounts every partition, flushes, switches the device off (USB, SCSI) and says it is safe to unplug. |
| **Format...** | a changeable drive or one of its partitions | Makes ext4, exFAT or FAT32 (the last two only where `exfatprogs` and `dosfstools` are installed; the dialog says so when not). A FAT32 label has no dot (`mkfs.fat` refuses it after the old contents are already cleared), so the page, the server and the helper refuse it up front. |
| **Partition...** | a changeable drive | A new GPT of 1 to 4 partitions (sizes in whole MiB, the last takes the rest) and a file system on each. |

Format and Partition erase the drive: the dialog lists what is erased, wants a phrase typed by hand (`erase sdb`, or `sdb` when the drive is empty) and asks for the
sign-in confirmation (`auth.confirm`; an API token or an Assistant run never passes). A drive that is mounted by anyone, or is the
system's, in use by LVM, RAID or swap, is refused with its reason, and no button is shown.

The root helper never trusts what the page saw. Every operation (`drive.mount`, `drive.unmount`, `drive.eject`, `drive.format`,
`drive.partition`; `apps/server/src/helper/drive-ops.ts`) reads the drives again as root, finds the drive by its `id` (the
fingerprint: a drive that left, or another drive at the same `/dev` name, is refused). The id is not enough to tell media apart (a card
reader keeps its serial and its name when the card is swapped), so every call also carries a **layout digest** of what the page showed
(`driveLayoutDigest` in `packages/shared/src/drives.ts`: size, serial, the partition table id, and each partition's place, size and UUID;
not mounts, usage or labels). The page pins it when the dialog opens (or the button is pressed); the server checks it before it
spends a confirmation, and the helper checks it again against its own fresh read and refuses with "The drive changed since you looked
at it" on a mismatch. The digest cannot tell **cloned media** apart: two cards flashed from one image (a Raspberry Pi or OS image)
have the same partition table id and file system UUIDs, and in a card reader the same serial, so swapping one for the other
between opening the dialog and confirming is not noticed. Nothing in the drive's metadata can close that; the dialog's list of
what is erased and the typed device name are the guard. A page that was open from before neod was updated sends no digest: it is
told to reload the page. It probes every partition with `blkid -p`
(an LVM or RAID member that the udev cache did not show still locks the drive), applies the rule above again and reads the drive once
more right before it writes. The programs (`lsblk`, `blkid`, `mount`, `umount`, `wipefs`, `sfdisk`, `mkfs.*`, `blockdev`, `udevadm`,
`tee`) run in one transient systemd unit each, with fixed paths and an argv built from validated values, outside the helper's own
sandbox (which has no device nodes). One operation per drive runs at a time, and every call is journaled with its arguments
(the drive's id, which can hold its serial number, as a short hash).
`/media/neo` is a small **tmpfs** (1 MiB, root 0755, `nosuid,nodev,noexec`), mounted at every boot by the unit `media-neo.mount`
(wanted by `local-fs.target`); `neo-helper.service` is ordered `After=` it, nothing more (no `Requires=`, `Wants=` or
`RequiresMountsFor=`: the helper never starts the mount, and a failed mount does not keep the helper from starting). The folders are
named after the drives' labels, so they never reach the root disk (the state lock promises no names on the readable root) and none
is left over after a reboot with a drive mounted. Each drive is a mount of its own on top, with its own options (the tmpfs flags do
not apply to it). Before every mount the helper checks that `/media/neo` is a real directory owned by root and not writable by
others (a link, or another owner, is refused) **and that it is a tmpfs** (`statfs`); where it is not, it refuses with "The folder
for drives is not a tmpfs". `verify.sh` fails as well when it is not a tmpfs with those flags.
Install stage 63 installs, enables and starts that unit. **When a drive is mounted below `/media/neo` at that moment** (a host that
ran the Drives build before the tmpfs existed), stage 63 does not start the tmpfs, because it would hide that drive's folder: the unit
stays enabled but not mounted, nothing starts it before the next boot (at boot it comes up before any drive is mounted), and
`verify.sh` fails its tmpfs check until then. Stage 63 writes the marker `/run/neo-media-tmpfs-deferred` (root's, on `/run`, so it is
gone after the reboot). The rule for the helper: **while that marker exists, a `/media/neo` that is not a tmpfs is accepted and only
the root-owned-directory check applies; otherwise it must be a tmpfs.** Ejecting the drive and running `install.sh` again also
starts the tmpfs (and removes the marker). Stage 63 also installs `e2fsprogs`, `fdisk`, `exfatprogs` and `dosfstools` when they are
missing, and `nvme-cli` and (on a UEFI host only) `efibootmgr`, which the erase of an old system disk after a system move uses
(optional: a failure is logged and skipped; without `nvme-cli` an NVMe drive is not formatted and the erase says so); `verify.sh`
reports which are there.

**A stopped erase of the old system disk can be run again.** Before its first destructive call the erase writes `eraseStartedAt` and
`eraseDriveId` (the drive's id, which carries its WWN) into `/etc/neo/system-move.json`. The erase removes the partition table, and
without it the disk no longer matches the record by serial and table id. So a disk with **no partition table, no partitions and no use
at all**, whose serial, size, model and drive id are those of the record, of a record that is the new system's, `kept`, and has the
note, counts as the old system disk again (it stays locked, the Erase button stays, the dialog names an empty table id). A blank disk
that merely looks alike (another serial, size, model or WWN, a partition, a mount, or a record without the note) does not qualify.
The helper runs the same rule again. When a program of the erase fails, the job names it with its exit code and the last line it
printed (secrets are taken out).

A **test aid** lets the real-host tests use a loop device as a drive: while the root-owned file `/etc/neo/drives-allow-loop`
exists (a regular file, owned by root, not writable by group or others), loop devices are listed as removable drives that the
system rule does not lock. The installer never creates it; it is absent on a real install, and `verify.sh` fails when it is there.

## What is scanned and when

- Every local file system the host lists as ext4, xfs, btrfs or f2fs, each as its own root, **every night at 04:00** host time
  and when you press **Scan now**. (The helper would also walk a vfat file system, but the host's list of file systems does not
  show vfat, so `/boot/efi` is not scanned.) The nightly scan waits while a VM or volume backup, an automatic update or an image
  build runs (it asks again every 5 minutes and gives up after 3 hours, with a log line).
- A NAS share is scanned **only when you ask**: open Space, pick the share and press **Scan this share**.
- The last 30 scans of each root that have a result are kept (plus the 5 newest failed ones, so a broken helper cannot fill the
  list); they are what growth is measured against.
- One scan runs at a time; **Stop scan** ends it and keeps what it had seen (shown as "did not finish"). Pressing **Scan now**
  twice at the same moment starts one scan.

### How the scanner works and its limits

The privileged helper walks the tree with `lstat` only: it never reads file contents, does not follow symlinks (it looks at a
link and never goes into it), stays on the root's device, skips `/proc`, `/sys`, `/dev`, `/run` and other mount points below the
root, and counts a hard-linked file once. It runs at the lowest CPU and disk priority (`nice -n 19`, `ionice -c 3`). A walk is
cut off after 30 minutes (local) or 2 hours (NAS); the partial tree is kept and marked incomplete.

**Race:** Node cannot pin a folder by descriptor, so someone who can write inside the scanned file system (for example a
container with a read-write bind mount) can swap a folder for a link while the walk is on it. The walk checks every folder's
device and inode after it listed it and again after it looked at its entries, which makes this much harder but not impossible;
the worst result is a few names and sizes of another place in the picture. No file content is read either way.

**`/home` and `/root` are counted.** The helper's unit has `ProtectHome=read-only`, so it can read them (and still write nothing
there). The sandbox binds them, and the folders the helper may write to (`/etc/systemd/system`, `/var/lib/libvirt/qemu/nvram`,
`/var/lib/libvirt/swtpm`, `/var/lib/libvirt/neo-firmware`, `/var/lib/neo-update`,
`/var/lib/neo-apt`), onto themselves; the walk recognises such a mount (same device, same folder inside it) and goes into it.

**Not everything on the disk is counted.** `/tmp` and `/var/tmp` are replaced by private folders of the helper
(`PrivateTmp`), so they are not seen; and any other mount point below the root is skipped (another disk, a btrfs subvolume that
is mounted separately, a bind mount of another folder). The Space view says **"Not counted by the scan: X"** (the file system's
used space minus what the scan found, shown when it is more than 1 GiB or 1 %) and lists the mount points the walk skipped, so
the gap is explained. A folder that is on another device without being a mount point (a btrfs subvolume that is not mounted, such
as Docker's layers on btrfs) is not counted either; the walk lists it there too. The list has at most 100 entries, in this order: the mount points one by one (a very long
list shows the first ones and "and N more mount points"); Docker's mounts per container below `/var/lib/docker/overlay2` and
`/var/lib/docker/containers` and `/var/lib/docker/rootfs/overlayfs` (containerd's image store) as one entry each (`/var/lib/docker/overlay2/* (85 mount points)`); then the folders of other
devices, where a folder that holds more than three is one entry with their number (`/var/lib/docker/btrfs/subvolumes/* (143
folders)`) and, if the list is still too long, the deepest folders are merged into their parents. What does not fit at all ends
the list as "and N more entries". An entry is cut in the middle at 4096 characters. Names with characters that steer a text
(line breaks, bidi controls) are shown with a `?` in their place. A part of that gap is normal (the journal and metadata of the file
system, blocks that are reserved for root).

The result is pruned: a folder keeps the children of at least `max(64 MiB, 0.05 % of the file system)`, at most 50 of them, and
the rest is one "N smaller items" row that cannot be opened. A tree has at most 50 000 nodes. Folders that could not be read
(permission denied, a root-squashed share) are counted and shown; their size is missing from the totals. A name that is not
valid UTF-8 (an old Latin-1 archive) is walked by its raw bytes and counted; it is shown with the replacement character, and
Files cannot open it by that name.

Sizes are allocated bytes (what the disk really uses). A sparse file, such as a VM disk image, shows both: "128 GB, 48 GB on
disk".

### The disks of a second box

With a second box ([second-box.md](second-box.md)) the Overview and Space have the same switch as Activity: a chip per computer
with its name and colour, and the word for one that is off, being updated or too old. The other sections have none: Drives shows
all computers, NAS shares, Where things are and VM reserve are about this server.

- The address names the box (`/disk?box=<id>`, `/disk/space/…?box=<id>`), so a reload or a copied link shows the same computer. An
  address without a box is this server's. One of a box that was removed goes back to this server's Overview.
- **Scan now** scans every local file system of the computer shown, and **Scan this disk** one of a box. Each computer has one scan
  at a time; the page of the other one says "box-2 is being scanned." with a link.
- The box is scanned **every night at 04:00** too (this server's time), when it is on. neod does not wake it for that. A box that
  is off at 04:00 is scanned when it answers before 10:00, else the night is left out, without a warning. The page always says when
  the last scan was. The scan waits while a machine of the box is backed up, restored or moved, or its hardware is checked, and
  gives up for the night after 3 hours, with a log line. A scan that fails is not repeated the same night. An update of the box's
  neod waits until a scan of it is over.
- After **Stop scan** the box may need up to a minute to end its walk and send what it has. A new scan is refused until then.
- The walk is made by the box's own `neo-helper`, with the limits above, and the box decides itself what may be scanned: a network
  share never is. The result is sent over the connection that is there already and kept in this server's database, so the last scan
  can be looked at while the box is off. The bars then say from when they are, and nothing can be scanned.
- What the box sends is checked and limited (8 MiB packed, at most 50 000 nodes, 40 minutes) before it is kept. A scan whose
  connection breaks fails and leaves the earlier ones as they are.
- The last 30 scans of each file system are kept, as here, but all scans of one box together take at most 256 MiB in the database:
  beyond that the oldest go. A file system the box has not named for 30 days (a disk that was taken out) loses its scans.
- **Who uses a folder** is asked from the box: its stacks, containers and machines. While it is off the folders are shown without.
- There is no **Open in Files** for a folder of a box: Files is about this server.
- A box on an older neod says that it has to be updated first.
- Growth is raised on Home for each computer, with the box's name ("Warnings on Home" below).
- Removing the box removes its scans.
- What neod knows of a box's file systems comes with its Activity. Without the feature `activity` there is no switch, and only this
  server's disks are shown and scanned.

## Reading the Space view

- **Disk** picks the root; **Treemap | Sunburst | List** picks the view (remembered on this device; the treemap is the default).
- Click a folder (a cell, an arc or a name in the list) to go in; the breadcrumb goes back. A file and an "N smaller items" row
  are not clickable. The address names the folder, so a link or a reload comes back to it.
- The treemap shows three levels at once: a folder is a box with a header (name and size) and its items inside; items too small
  to see are one "N smaller items" cell. The sunburst shows up to four rings. Go deeper by clicking in.
- Hover a cell or an arc (on the phone: tap it once; a second tap goes in) for a card with the name, path, size, share of its
  folder and of the scan, the entries below it (as far as the scan kept them) and who uses it, when that is already known.
- **Growth since** compares with an earlier scan (default: the one before the latest). A folder that grew shows a badge such as
  "+12 GB"; one that was not in the earlier scan says "new". A name that fell below the pruning size reads as gone.
- The list is a tree and the accessible view: a row per item with an arrow, indentation, size, share of its folder and a bar. A
  folder's items are asked for when you open it. Up and Down move, Right opens (then goes in), Left closes (then goes out),
  Enter goes into the folder, Home and End jump; **Expand all** and **Collapse all** work on the levels already loaded. What is
  open is kept while you move around. A focused row shows the same card. The charts are one picture for a screen reader, with
  a summary of the biggest items.
- **Open in Files** opens the folder (for a file, the folder that holds it) in the Files app.
- On the phone the chart is above the list.

## Shares' roles and names

A NAS share takes one of two roles, each on one share at most:

- **neod's share**: each server keeps its folder there (`<server folder>/docker/<stack>`, `<server folder>/backups/…`,
  `<server folder>/machines`, `<server folder>/images`). The stack NAS folder picker suggests `<server folder>/docker/<stack>` on
  this share, and says so when that folder is not there yet.
- **Home share**: the login user's files on the NAS, the same on every server. It is not linked into the home folder.

Giving a role that another share holds asks first and moves only the role. Nothing is copied or moved on the NAS by that.
The display name (up to 40 characters) is shown instead of the mount name; an empty name shows the mount name again.

## Who uses a folder

Owners are computed when you look, not stored with the scan:

- Docker: each container's mounts (bind sources and named volumes) from `docker inspect`, with the stack and service from the
  compose labels; a container without them is a loose container. A stack that is not deployed shows the folders its compose file
  would bind as "planned".
- Machines: each machine's disk files, CD images and shared folders, and the machines' disk folder.
- neod itself: the Docker root (images, volumes, build cache), each stack folder, neod's data folder, the backup cache, the notes
  folder, NAS mount points, `/var/log` and the journal, `/var/cache/apt`.

A folder inside a mount shows that mount's owner too. Each owner is a chip that links to the app that owns it (the stack's
Storage tab, the machine, Docker, Backups, Maintenance, Notes). A container of a compose project that is not one of neod's
stacks (started by hand) links to Docker's container list, since there is no stack page for it.

If Docker or libvirt cannot be asked, those owners are left out and the rest still show.

## Data disks

A data disk is a second disk that neod connects at every start of the server, for your own files, the disks of virtual machines, the
data of apps, Docker's images and Drop. There can be eight. The files of the first one are at `/srv/disks/disk1`, whatever you call
it. neod keeps its own things in the folder `neod` on it and touches nothing outside that folder.

Data disks are set up in the panel, by the owner signed in with a browser. An API token and the Assistant can do none of it. A second
box has no data disks.

### Set up a data disk

Open **Disk > Drives** and press **Set up as data disk...** on the card of a drive that nothing uses.

1. neod looks at the disk, read only, and says what is on it: the size, and the names in its top folder. They are stored nowhere.
   Of a disk that was a data disk of neod it says that too, and which things of neod are still on it (the data of apps, disks of machines,
   Docker's images, files of Drop), without their names.
2. You choose what happens to it:
   - **Keep the files**: for a disk that was made for Linux (ext4 or XFS) and has no errors. Your folders stay as they are. If the disk was not
     shut down cleanly, neod first finishes writing what was still waiting. Files that belong to another user can be read only for neod.
   - **Erase and start empty**: everything on the whole disk goes for good. The page names every part of the disk, also one that
     neod did not look into or cannot read, with its size, and what is in the part it looked at. You tick that you have a copy,
     type the phrase (`erase sdb`, or `sdb` when the disk is empty) and give your password.
3. You give it a name, which can be changed later.
4. neod checks the disk again, erases or checks the files, connects the disk and adds its folder. You can close the window: the card
   shows how far it is.

When something fails, the page says whether your files are unchanged or the disk is half made. A disk whose set up was cut off stays on the page as **Not
finished**: set it up again, or take it off the list. Taking it off changes nothing on the disk.

An encrypted disk of another neod, or of this server before it was installed again, is recognised: the page shows the command that
uses it again with its files, `sudo neo disks use-again disk1 /dev/sdb1`, to be run in the terminal of the server.

### Encryption and the recovery key

When the server's own disk is encrypted, a disk that neod erases is encrypted too, always. A disk whose files you keep is not, and
the page has you confirm that. When the server's own disk is not encrypted, data disks are not either.

An encrypted disk opens by itself in this server. Anywhere else, or when this server breaks, only its **recovery key** opens it. It cannot
be guessed or made again, so write it down:

```
sudo neo disks recovery-key disk1
```

neod shows the key only there, in the terminal of the server. No page, log, message or backup of neod has it. Afterwards press **I wrote it
down** on the disk's card. Until then the card and Home remind you. You can take that back when you lose the note, and it is asked again when
the disk is erased again, because it then has another key.

The card also says whether there are **safety copies of the disk's lock**, the small part of the disk that its keys open: one on this server
and one on the backup share. `sudo neo disks header-backup disk1` makes a missing one. More on both is under "An encrypted data disk" below.

### Use it

The card names what uses the disk, with a link to each, and leads to the places where you can put more on it:

| What | Where you choose the disk |
|---|---|
| Your own files | **Files**, under **Disks**: one place per disk. neod's own folder on it is shown and cannot be opened there |
| The disk of a virtual machine | when you make the machine, or **Move disk** on its Hardware tab |
| The data of an app | when you install the app, or its **Storage** tab |
| Docker's images | **Docker's images** on the same page |
| Drop | **Drop > Settings**, where its files are kept |

A stack of your own may also use any folder of yours on the disk (`/srv/disks/disk1/photos`), but not the whole disk and nothing in
neod's folder. For Drop, a disk that is not encrypted has to be accepted with a tick. The server itself never moves onto a data disk
([system-disk-move.md](system-disk-move.md)).

### When the disk is away

A stack with a folder on a data disk does not start while the disk is not connected, so it never starts on the empty folder
below. When the disk goes while the stack runs, neod stops the stack, and starts it again once the disk has been back for half a
minute. A stack you stopped yourself stays stopped. Home has one item for the disk that says how many apps wait for it. A
removable disk that nothing uses is quiet.

While it is away nothing is written in its place, so the system disk does not fill up. Machines with a disk on it do not start, Files says why it
cannot open it, and Drop is off: guests with a link see the same page as for a link that does not exist. The card says what waits for the disk and what
to do. neod looks every half a minute and connects the disk when it is back; **Look again** does it at once.

| The card says | What it means |
|---|---|
| Missing | The disk is not there. Check its cable and power |
| Being checked | It is there and is being connected. That can take minutes on a large disk |
| Not connected | It is there and could not be connected, also after **Use again**. It may have errors; neod does not repair disks. **Look again** and every start of the server try it once more, until you press **Stop using...** |
| Locked | It is encrypted, and this server's key does not open it. See "An encrypted data disk" |
| Read only | It had errors, and nothing new is saved on it. Copy what can still be read, and look at **Health details** |
| Errors | It had errors, and neod cannot read it now. Restart the server: that connects it anew. When nothing uses the disk, **Stop using...** and then **Use again** does the same. If neither helps, copy what can still be read off it in the terminal of the server (its files are at `/srv/disks/disk1`), then look at **Health details**: the drive may be broken |
| Wrong disk | Another disk is in its place. neod does not touch it |
| Not set up here | neod remembers it, but this system does not connect it, for example after the system was installed again: `sudo neo disks repair` |
| Cannot be read | The file that connects it was changed by hand. The card says which one to remove |

### When the disk is broken

Copy what can still be read. neod keeps the disk on the list, so what used it goes on waiting, and nothing starts on an empty place. To go on
without it, keep to this order. **Forget the disk last, and set up no new disk before that**: until then neod knows what was on it, and
keeps the old copies.

1. Docker's images: **Use the system disk again**, on the same page. Without them no app runs.
2. **Look at what is left**: the old copies on the **Storage** tab of each app, the old disk files on the machine's page in **Backups**, and
   the backups themselves. An old copy is the data from before the move, and it may be all there is. Delete none of them now.
3. **Set up again or restore.** Apps: the four steps in [stack-data.md](stack-data.md), under "When the disk is away". Machines: restore them
   from their backup; without the data disk they go to the system disk.
4. **Forget the disk**: `sudo neo disks forget disk1` names what still has its things there: machines and apps, also those that are off, apps
   with a folder of your own on it, and old copies that lie there. With `--yes` it takes the disk off the list all the same. Only the
   command line can do that.
5. Drop then asks for another place. Now you can set up a new disk.

The card of a disk that is missing, cannot be connected or has errors says the same and shows the command of step 4.

A disk that you set up afterwards may get the same place (`/srv/disks/disk1`). It is another disk for neod: Drop does not go to it until you
choose it, with the tick when it is not encrypted, and a stack that waited for the old one is not started on it by itself. Start the stack
once its files are there.

When you connect the **same disk** again with its files kept, neod knows it by the mark on it as long as an app's data, an old copy or Drop
is still to be found there. It gets its place back when that is free, and what neod put there can be used again. When another disk has the
place by then, it gets a free one, and the app says how to bring it back. Erased, it is a new disk.

The mark (the file `.neod-disk`) counts only on the file system it was made for. Files that you copied to another drive, with the mark among
them, make that drive a disk of its own: no app starts on the copy by itself. A copy of the whole drive, block by block, cannot be told from the
drive: do not connect the copy first.

### Take it out

- **Stop using...** disconnects the disk until you press **Use again**, also over a restart of the server. Every file stays on it. While something runs on it the page names
  what that is, with links; what is off and has its things there is named too, and does not start until the disk is back.
- **Eject** is for a removable disk: neod writes out what is left and switches it off. It connects by itself when you plug it in again.
- To give the disk away for good, move or remove what is on it, then `sudo neo disks forget disk1`. The files stay on the disk: erase it
  with **Format...** if nobody is to read them.

### Machine disks on a data disk

The disks of virtual machines can lie on the system disk or on a data disk (in its folder `neod/machines`, where only root can
look). You choose the place when you make a machine or add a disk to one. Each disk of a machine says on the machine's
**Hardware** tab where it lies.

**Move disk** on that tab brings a disk to another place of this server:

- The machine is off while its disk is copied. If it runs, tick that neod may shut it down for this; it is started again afterwards.
- neod copies the disk, reads the copy back and compares it, and only then points the machine at the new file. The comparison proves
  that the copy is the same, not that the drive below will hold it. If anything fails before the switch, or neod or the server stops
  in the middle, the machine stays on its old disk and the unfinished copy is removed.
- From the switch on neod never deletes the new file by itself. A machine that does not start on it goes back to the old file only
  when nothing was written to the new one; otherwise it stays on the new one and the job says so. A new file that no machine uses in
  the end is on the list of old disks. When a cut leaves the machine on its old file although the new one was written to later, neod
  starts nothing, says so in the machine's log and leaves the choice to you.
- neod does not move a disk whose definition says more of its file than where it is (encryption by libvirt, a part of a file).
- The old file is kept. Remove it on the machine's page in **Backups** when everything works.
- A machine with snapshots has to lose them first: they belong to where the disk lies now. The same goes for a saved state.
- A disk in a folder neod does not manage (say `/mnt/ssd`, made by hand) is not backed up, and the tab says so. Move disk brings it in.
  neod does not touch that old file; the end of the move says where it still lies.

When the data disk is not connected, a machine with a disk on it does not start and says which disk is missing. When the
disk is back, neod starts the machines on it that are set to start with the host and are off because the disk was missing; one you
turned off, and one where neod does not know for sure why it is off, stays off. While such a machine runs, or neod copies or backs up
its disks, the data disk cannot be stopped, removed or forgotten. `sudo neo disks forget disk1` names the machines that are off and
have a disk there, and takes the disk off the list only with `--yes`. A clone and a disk added without a choice lie on the system
disk. A backup of the machine is restored to the data disk it came from, or to the system disk when that data disk
is not there. A machine that moves to another box gets its disks in the machine storage there; a second box has no data disks.

### Apps on a data disk

Docker stacks can keep their data on a data disk too (in its folder `neod/apps`). You choose the disk when you make the app and move
the data later on the app's **Storage** tab. While such an app runs or waits, the disk cannot be stopped, ejected or forgotten.
`sudo neo disks forget disk1` names the apps that are off and have data there; with `--yes` it takes the disk off all the same, and
those apps go on waiting for it. All of it is in [stack-data.md](stack-data.md).

### Docker's images on a data disk

Docker keeps its images, the layers of containers and the build cache in `/var/lib/containerd`. **Docker's images** in Disk > Drives
(shown once there is a data disk) moves all of that to a data disk, into its folder `neod/docker`, and back, or from one data disk
to another. It is one choice for the whole server. Volumes and the folders of your stacks stay where they are.

What it costs, before you do it:

- **Every app is off while it copies.** neod stops Docker, copies, reads the copy back and compares it, switches, and starts what ran
  before. Many gigabytes of small files take from minutes to hours.
- **From then on Docker needs that disk.** While it is not connected Docker does not start, so no app runs, and neod's own work that
  needs a container (backups to restic, building images, scans) is refused with the reason. The server, neod and the virtual machines run on. Home and the
  disk page say which disk is missing. When it is back for half a minute, neod starts Docker again.
- On a disk that is not encrypted, what is in the images and in the layers of containers can be read by whoever has the disk, also when
  your system disk is encrypted. The page says so.

If something fails before the switch, or you stop the move, or neod or the server stops in the middle, Docker starts again on the old
place first; the unfinished copy is deleted after that, in the background. When the disk does not let go of it (it can only be read, say), neod tries again every
ten minutes, and no move to that disk is possible until it is gone; other moves are.

After the switch it goes back when Docker does not have the same images and containers there, or when a container that ran before does
not start or falls over in its first seconds, also at a second try; the job names it and says why. A container that restarted or was unhealthy shortly before
the move is started again and does not count, nor does one that Docker removes when it stops (`--rm`). A container that you had stopped
and that has `restart: always` can run for some seconds when Docker starts, until neod stops it again.

The old copy stays until you press **Delete the old copy**; until then its disk has no more room than before, and nothing can be moved to
where it lies. An old copy on the system disk also keeps Docker's images from going to a data disk again: delete it first.

It is refused, with the reason, when the disk is not connected or has not enough room, when its file system does not say the type of a
file in a folder (XFS made with `ftype=0`), with Docker's older image store (`overlay2`; neod moves the one of containerd, which new
installs have), when Docker or containerd keeps its data somewhere else already, with `live-restore`, without `rsync` 3.4 or newer, and while
another job uses Docker. To a data disk it needs **Docker 29.4 or newer** (the version that runs): an older one that has to start without that disk forgets its
containers, and with them which unnamed volume belongs to which app. Back to the system disk it goes with any version. While Docker's images are on a disk, that disk cannot be stopped, ejected or forgotten.

**When that disk is broken**, press **Use the system disk again**, or run `sudo neo disks docker system --yes` on the server:

- When the old copy is still on the system disk and no container was made since the move, Docker starts with it. Lost is what apps wrote
  outside their volumes since then, and the images fetched or built since.
- Otherwise Docker starts with no images. neod makes the containers of your stacks again from their files and fetches their images; the
  stacks that were off stay off. Lost are images built on this server, containers that belong to no stack, and files apps wrote outside their volumes. The page
  names what it knows of these. Fetched images can be newer than the ones the apps ran with (`:latest`, `postgres:17`), and a newer one may
  change an app's data; a digest or a full version in the compose file prevents that. A volume without a name stays with the container of
  its stack; a container you make again by hand gets a new one. An image from a registry you have to sign in to needs that sign-in to be there still.

`sudo neo disks docker` says where Docker's images are, `sudo neo disks docker disk1 --yes` moves them; neod has to run for that.

How it is done: `neo-docker-store.service` puts the folder of the disk over `/var/lib/containerd` (a bind mount) before containerd starts,
and small additions to the units of containerd and Docker (`/etc/systemd/system/{containerd.service,docker.service,docker.socket}.d/60-neo-docker-store.conf`)
make them wait for it and refuse to start without it. No file of Docker's packages is changed, so updates of Docker, containerd and
neod keep the place. neod can be updated while the disk is away or broken: the update leaves out what has to ask Docker and says so. **Uninstalling neod** stops Docker, takes these units away and says where the images lie; to go on with them, move them back first.

### An encrypted data disk

On a system whose own disk is encrypted (the preboot encryption, `docs/encrypted-state.md`), a data disk that neod erases is
encrypted too: LUKS2 on its one partition, ext4 inside. There is no choice, and no second password: the system opens the disk with a
key of its own at every start. On a system that is not encrypted, also one with the older state lock, the disk stays plain: a key
on a disk anyone can read would protect nothing. A disk you keep with its files stays as it is.

- **The keys** are in `/etc/neo/disk-keys`, for root alone, on the encrypted system disk: `disk1.key` opens the disk at the place
  `disk1`, `recovery/disk1` is its recovery key. neod's backup does not hold them, nor does the copy of `/etc` an update of the system makes:
  when `/etc` is lost, the disk needs its recovery key.
- **The recovery key** is what opens the disk when this system is gone. Look at it with `sudo neo disks recovery-key disk1` (it asks for
  the password of the system disk) and keep it away from the server. It says which disk the key is for, and which earlier disks of
  that place it has a key of.
- **The header** of the disk holds what its keys open. When that part of the disk is damaged, nothing opens it without a copy, so neod
  keeps two: `/etc/neo/disk-keys/disk1.header` on the system disk, and one on the backup share (the one of the Docker backups), in
  the folder `neo-disk-headers`, encrypted with the disk's own recovery key and named after the id of the encrypted partition. Both are
  made when a disk is set up or used again, and the older ones of that disk go. When one could not be
  made, the job says which and why; `sudo neo disks header-backup disk1` makes what is missing then, neod does not try again by itself.
  How to put one back is below.
- **On a new system**: `sudo neo disks use-again disk1 /dev/sdb1` asks for the recovery key, gives the disk a key of the new system in
  place of the old one, and connects it with its files. `lsblk -f` shows the partition (`crypto_LUKS`). neod looks into the disk
  first and changes nothing on it unless it finds its own marker there, so another encrypted disk, also the system disk of another
  server, is left as it is. A command that was cut off can be run again and finishes what is left to do. When it was cut at its very
  end, with the disk connected already, it says so, and `sudo neo disks repair` takes the disk into neod's list.
- **Forgetting a disk and uninstalling neod** close the disk and leave its keys, also with `--purge-data`: without them only the
  recovery key opens it. Remove them by hand when you do not need the disk. When another disk is set up at the same place, the older
  keys go to `/etc/neo/disk-keys/old`. `sudo neo disks use-again` connects a forgotten disk again without the
  recovery key, at any free place; when neod still knows what is on it and the place it had is free, only there.
- A disk that is there and could not be opened shows in `sudo neo disks list`; `systemctl status neo-data-disk-open@disk1.service`
  says why.
- **At the start of the system** a missing or broken data disk, encrypted or not, never stops it, but it can hold it up. The wait
  for a disk that is not there ends after ten seconds. A disk that is there and answers badly gets up to a minute to mount; an
  encrypted one gets half a minute to open before that, and up to 20 seconds more when it has to be given up. A disk that only has a
  long journal to finish goes on after that minute, and is there when it is done. The same holds when you connect it in the panel: it
  says that the disk is still being checked.

**Putting the header of a disk back.** Only for an encrypted data disk that does not open although its key is there. A header on
the wrong partition makes that partition unreadable, so compare the ids first:

1. `sudo cryptsetup luksUUID /etc/neo/disk-keys/disk1.header` says which partition the copy is of. When this system has none, take
   the one of the share: `sudo -u neo cp /mnt/neo/<share>/neo-disk-headers/<file> /tmp/copy`, then
   `sudo neo disks read-header /tmp/copy /root/disk1.header`. It asks for the recovery key of the disk and says the id.
2. `sudo cryptsetup luksUUID /dev/sdb1` must say the same id. When the damaged disk says none, find it by its model and serial number
   (Disk > Drives) and go on only when you are sure that it is this disk.
3. Press **Stop using...** in Disk > Drives first, also when the card says "Locked": otherwise neod may connect the disk again while
   you work on it. When the card has no such button, go on without it. Then
   `sudo systemctl stop srv-disks-disk1.mount neo-data-disk-open@disk1.service` and
   `sudo cryptsetup luksHeaderRestore /dev/sdb1 --header-backup-file <the header>`.
4. Press **Use again**, or **Look again** when you did not stop it. After "Stop using" only **Use again** makes it stay: a disk that was
   connected by hand is off again after the next restart of the server. Remove the files you made in step 1.

## Drive health

neod asks every drive of this server and of an added box how it is, with `smartctl` (package `smartmontools`, installed by the
installer; `install/README.md`, "Drive health"). The root helper only reads: it never starts a self-test and never wakes a hard disk
that is asleep. It asks 3 minutes after neod starts, every 6 hours, when a drive appears, when a box connects (not a drive it asked
within the last hour), and on "Check now" (once a minute per drive at most). A USB drive whose adapter does not answer twice is left alone until it is plugged in again. A
virtual disk, an SD card and a loop device have no health data. neod keeps the last good answer of each drive, so a sleeping drive
and a box that is switched off show their last values. No serial number is in what the page gets.
A drive is shown as asleep only when `smartctl` says it is in standby; one that cannot be asked for its power mode (`smartctl`
calls that "SLEEP") is shown as not read.

A drive that warns or is failing, that at the rate it is written to lasts less than a year, or that is past the maker's figure, is
told on Home (one item per drive) and on its card. A failing drive also goes out by e-mail and push, early wear by e-mail alone
with a reminder a week later. A data disk that has not been connected for two minutes goes out by e-mail and push. Each of the
three can be switched off under **Tell me** at the end of Disk > Drives.

### When a drive is failing, and when it warns

| Chip | What makes it |
|---|---|
| **Failing** | the drive's own overall verdict; an NVMe drive's critical warning (other than the temperature); 100 or more sectors that could not be read or were replaced (attributes 5, 197, 198); a value the drive itself marks as pre-failure that is below the maker's limit now |
| **Warning** | any such sector; reads that failed for good (attribute 187, which alone never makes a drive failing); 90 % or more of the expected life used; NVMe spare space running low; too warm in two readings in a row; a failed self-test; new errors of the cable or connection in the week before the last reading; less than a year left or past the maker's figure |

Any other value below the maker's limit (a warm hard disk's airflow temperature, say), and one that was below it in the past only,
changes neither the chip nor Home; its number is among "All values from the drive". A warning does not end while a drive is asleep
or its box is off.

### On the page

With more than one box the drives stand under a heading per box; with one box there is no heading. A removable drive says so on its
card. Another box's drive has no partition table and no buttons: changes to it are made on that box. While a box does not answer
(or is being updated) its cards show what was last read, and a banner says from when.

**Health details** opens a sheet at `/disk/drives/<box>/<drive>` with a chart of what was written each day of the last 30 (the same
numbers as a table), what the drive says about itself, the raw values and **Check now**. Home's items open the same sheet. The page
asks the server every 60 s; the list of drives and partitions of this server is read every 5 s as before, and either one works when
the other fails.

| Number | What it is | When there is none |
|---|---|---|
| Wear | the drive's own figure of its expected life used: NVMe "percentage used", the standard's device statistics, or a life value that smartctl's drive database knows by that meaning | **Not reported**: many drives say nothing, and neod does not guess. Also for a hard disk, for a value that may mean something else, and where two figures of the drive contradict each other |
| Total written | the drive's own count since it was made | **Written since** a date, neod's own count, when the drive has no usable figure |
| Written per day | neod's count, the average of the full days counted (30 at most), today left out | **Not yet** before the first full day; **Nothing** below 50 MB a day |
| Time left | from the wear figure and the rate, else (also where the wear figure is still too coarse) from the maker's rating you typed in | the card says why: fewer than 7 days counted, a hard disk, almost nothing written, too little wear to work from, no total (yet), no health data, a failing drive, past the maker's figure (100 % used, or more written than the rating) |
| Temperature | the last reading | **Not reported**; **Unknown** while the box does not answer (the banner says from when), and, with when it was last read, while the drive sleeps, could not be read or was not asked since neod started |

Where the wear figure says too little and the drive has a total, the card offers **Type in the maker's rating** (the TBW figure of
the data sheet). neod keeps it with the drive. While a typed rating counts (it is what "Time left" is worked out from, the drive
is past it, or there is not yet enough to work out a time) the sheet has a **Change** next to it (not while the drive's box is
away): the same dialog, filled with the value; saved empty, the rating is gone. Another figure starts over: a warning the old one
raised does not stay, unless the drive's own wear figure (5 % or more) speaks for it. A day that was not counted is a dash in the chart, not a zero. A reading of the counters that says more than 20 GB a second were moved cannot be true: it is not
counted, and neod's log says so once a day.

**See which apps write** in the sheet opens Activity › Disk use for that computer over 30 days ([processes.md](processes.md#disk-use)),
all its drives together. It is there while the Activity app is on.

Home also has a **Drives** row: how many there are, or how many are failing or warned about. It is left out on a network that may
not open the Disk app. A row **Data disks** says how much is free on them, or which one has a problem.

On the mock host `NEO_MOCK_DRIVE_HEALTH` picks the situation: `healthy` (the default), `worn`, `failing`, `unused`, `nowear`,
`twodays`, `notool` or `boxoff`; `NEO_MOCK_BOX=1` adds a second box with its drive. The apps of Activity › Disk use have days
before today that go with the situation; `NEO_MOCK_DISK_USE=fresh` leaves them out, as right after the install.

## Warnings on Home

- A local file system above 85 % is a warning, above 95 % an error (`disk-full:<mount>`).
- A folder of more than 1 GiB that grew by more than 10 GiB or by more than 50 % between the last two nightly scans
  (`disk-growth:<root>:<path>`), at most 5, the biggest growth first. A scan you start by hand (Scan now) is not one of the
  two, so it does not hide the night's growth; a NAS share, which is only scanned by hand, compares its last two scans.

Of a second box the same two are raised, under the name you gave the box. The names of folders and mount points there are the box's
own text, which may be meant for whoever reads it:

- Home names a folder or mount point only when its path is an ordinary one, and only to you in the panel. The Assistant, MCP and API
  tokens read "A folder" or "A file system" there.
- The scan job (its message, steps, target and log, which the Assistant, MCP and API tokens read too) never names a folder of the box
  and does not repeat why the box's scan failed. It names a mount point only when that is an ordinary path of at most 64 characters,
  else "a file system". The reason of a failure is at the disk on the Overview.
- The scans themselves do hold the names. The Assistant and MCP have no way to those of a box. An API token that may read the panel can
  ask for them (`disk.node`, `disk.compare`, `disk.scan.status`), as for this server's.

Both link into the Disk app at that disk or folder. The existing warning about the machines' pool stays.

## Assistant and MCP

The Assistant tool `disk_usage` (read) gives the file systems and the biggest folders under a path with owners and growth since
the previous scan; it is offered over MCP like the other read tools. It is about this server only.
