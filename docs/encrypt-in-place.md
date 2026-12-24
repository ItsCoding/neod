# Encrypt this disk in place

**Do not use this on a real computer yet:** the steps were tested with stand-ins, not yet on a real disk.

For a host with **one SSD** (UEFI, GPT, Debian with `/` as plain ext4 on a partition of that SSD). The system stays where it is; neod splits
`/boot` off it, then encrypts the root partition **in place**, in two reboots and a background pass. A host with a second disk, or a new
one, should use the system move tool instead (`docs/system-disk-move.md`: it copies the system to a fresh encrypted disk and leaves the old one as it was). Both
paths end in the same preboot unlock environment: a small program in the initramfs that asks for the password (lock page, `ssh -p 2222`
or console) before the system starts. What that environment is, what `/boot` shows, the tries, the recovery kit and the header backups are
in `docs/encrypted-state.md`.

It takes a person at the machine: a reboot, a password typed at the unlock page, `ssh` or the console, and a few commands.
There is no button in the panel for it. The Encryption card (Settings > Sign-in security) shows the commands.

**Read this before you start:**

- **Not proven on a real disk yet.** Every step was tested with stand-ins for the commands (`e2fsck`, `resize2fs`, `sfdisk`,
  `cryptsetup` and so on) and with cuts simulated by stopping the script at a chosen point. No real SSD, no real power cut and no
  real initramfs were part of those tests; that is the next milestone. The backup is the plan for everything the tests cannot show.
- **After the request is armed, a reboot stops the host at a prompt.** The next boot waits for the new disk password (step 6) for as
  long as it takes: the host does not boot, and nothing else on it runs, until someone answers or the request is taken back.
  An unattended host (a power cut, a kernel-update reboot) stays down. Arm it only when you can be at the machine, or on the network
  with the code, for the next reboot.
- **A request that is older than 24 hours is not run.** The backup check is as fresh as the moment you armed the request. After a day
  the unlock environment refuses it (`split-refused` / `encrypt-refused`, reason "request too old") and the host starts as it was. Run
  the command again.

**What you need first:** the host boots in UEFI mode; backups of every stack and VM and a copy of the neod database less than a day
old on a network share (the check refuses without them); at least 1 GiB of free memory, and **2 GiB of RAM in all** (the password check
needs up to 512 MiB on top of the unlock environment); a swap *file*, not a swap partition; and the
BIOS set to power on after an AC loss (a host that is off cannot unlock itself).

## The steps, in order

Replace `/dev/sda2` with the partition that holds `/` (`findmnt -no SOURCE /`).

### 1. Check

```
sudo neo-preboot inplace check --root-part /dev/sda2
```

Read-only. It lists what stops the encryption and what it will do:

- the partition is ext4 directly on a GPT disk (no LVM, RAID or device mapper), the ESP is on the same disk;
- there is room: 1 GiB for the new `/boot`, 32 MiB for the LUKS header, and 10 % free space on top of the data;
- no swap *partition* (it would hold memory in plaintext);
- the unlock environment is complete (`sudo neo-preboot prepare` first, with your ssh key, and for the Tailscale part the auth key of the
  separate unlock node: `docs/system-disk-move.md`, "Your part");
- the backups below;
- no earlier run that is still open.

Nothing is written. Run it as often as you like.

### 2. Backup

The check demands a successful backup less than a day old of every stack and VM and of the neod database, and that the backup
repository lies on a network share, not on this disk. In-place encryption rewrites every block of the disk: if the power is cut at
the wrong second, **the backup is what saves you**, and a backup on the same disk is gone with it. Also keep the recovery material
you already have (the recovery kit) off the box.

### 3. Split `/boot` off the root partition

```
sudo neo-preboot inplace split --root-part /dev/sda2
```

It repeats the check, then asks you to type the first eight characters of the partition's UUID and the word `shrink`. It writes
the request into the step record on the ESP (`EFI/neod/inplace.json`) and builds the initramfs images that carry the step. **It does
not reboot and it does not touch the disk.**

### 4. Reboot (the split runs)

At the next boot the unlock environment (the initramfs, before `/` is mounted) does the work, with nothing of the disk mounted:

1. `e2fsck` of the file system, then `resize2fs` shrinks it by 1056 MiB (1 GiB for `/boot` and 32 MiB of slack);
2. the partition table is changed: the root partition gets 1 GiB smaller, a new partition `neo-boot` (ext4, 1 GiB) is added behind it;
3. `/boot` is copied into the new partition and compared; the line for it is added to `/etc/fstab`.

It takes minutes. The host then boots normally (still unencrypted). A service (`neo-preboot-inplace-finish`) reinstalls GRUB on the
new `/boot`, rebuilds the images and only then removes the old `/boot` files from the root. If that finishing fails, it writes
"boot split not finished: <reason>" into `/var/lib/neo-preboot/check.json` (the file `neo-preboot status` reads); the old `/boot`
files then stay where they are. `neo-preboot inplace status` does **not** print that text: it prints `step: split-done` and the pass
line only. **`/boot` now shows as a mount of its own** (`findmnt /boot`) and the old files under it are gone from the root file
system.

If something in the unlock environment does not match the plan (the partition changed, `e2fsck` fails, the copy of `/boot` differs),
it writes `split-refused` and a reason into the record and the host starts as it was, **except** when the refusal comes after the
`/boot` line was written into `/etc/fstab`: then `/boot` is already the new partition and a retry plans from the shrunk size. Look
at `findmnt /boot` and `neo-preboot inplace status` (it prints the step and the reason) before you try again.

Check that the host starts normally and that `sudo neo-preboot inplace check --root-part /dev/sda2 --for encrypt` is clean.

### 5. Encrypt (the request)

```
sudo neo-preboot inplace encrypt --root-part /dev/sda2
```

It repeats the check, then asks you to type `encrypt this disk in place`. It writes the unlock configuration
(`/etc/neo/preboot.conf`, layout `inplace`) and the step record, installs what the unlock environment needs (`neo-preboot ensure-packages`)
and builds and pins the images. **It does not reboot and it does not touch the disk.** Changed your mind before the reboot?
`sudo neo-preboot inplace cancel` takes the request back.

**It prints a one-time code, once:** `ONE-TIME CODE: XXXX-XXXX-XXXX-XXXX` (16 letters and digits, 80 bits). Write it down now. Only its SHA-256 is kept in
the step record, and at 80 bits that hash is of no use to anyone who reads it; there is no way to show the code again. If you lose it, take the request back (`inplace cancel`) and arm a new one (a new
code), or use the console at the machine, which does not ask for it. The code is why a stranger on your network cannot set the
disk password first (see step 6).

### 6. Reboot (the encryption starts, you set the password)

The unlock environment does not find a LUKS volume but the plain partition of the request, so it asks for a **new disk
password** instead of an unlock password, and **it waits there**: the host does not start until a password was chosen (or a
refusal, below). Choose it in one of three places:

- the console at the machine: the new password, twice;
- the unlock page of this host in a browser: the **one-time code**, the new password, the password again;
- `ssh -t -p 2222 root@<host>` (or the word `set-password` after it): the one-time code, then the password twice.

The console does not ask for the code (whoever sits at the keyboard is you); the page and ssh do, because anyone on your LAN or
tailnet can reach them. A wrong code counts like a wrong unlock password (5 tries per address and 20 in all per 15 minutes); someone
who guesses wrong on purpose can use up the 20 and lock the network out of this step, and then only the console is left. The password
is 12 to 512 characters; control characters and the form of a recovery key are refused. It is in no file of the disk, no argument
list and no log. The first accepted request per boot wins.

Then, still before the system starts:

1. `e2fsck`, a shrink of the file system by up to 32 MiB (the LUKS header goes in that space), if it is not that small already;
2. `cryptsetup reencrypt --encrypt --type luks2 … --init-only --reduce-device-size 32m` (argon2id, 512 MiB of memory where the
   machine has it, 2 s). The header is written, the volume is active, and the system starts from the (so far only partly
   encrypted) volume.

If `e2fsck` (after an automatic repair attempt) or `resize2fs` fails, or `cryptsetup` cannot make the header, or the size cannot
be read, the unlock environment writes `encrypt-refused` and the reason into the record, drops the password and **the host
starts plain, as it was**. The reason is on the console and in `neo-preboot inplace status`. Take the request back with
`sudo neo-preboot inplace cancel` or arm it again. Where the disk is no longer plain (the header exists), nothing is refused: the
volume is opened as every other.

### 7. The background pass

After that boot the system runs normally and `neo-preboot-reencrypt.service` encrypts the rest of the disk, in the background with
idle I/O priority. Roughly `data in use / 150 MB/s` (on slower disks and under emulation: about 45 MB/s, so 20 GiB take 8 minutes
there). The panel shows a progress bar on the Encryption card (Settings > Sign-in security); or:

```
sudo neo-preboot inplace status
sudo neo-preboot inplace pause     # stops after the current step; nothing is lost
sudo neo-preboot inplace resume
```

`inplace status` prints `step: <the step of the record>` (for example `encrypt-running`, or `encrypt-refused`, `none` when
there is no record), `reason: <why>` after a refusal, and `pass: <state>, <n> % (<done> of <total> MiB)`, plus `speed:` while it runs. It does not print the "boot split not finished" text (that is in `check.json`). After a restart it
shows the last copy of the progress and says so. `inplace status --json` prints the progress record, or `null`.

For the pass to be able to resume after every restart, the password must be in memory. **This is the one place the password is
kept:** `/run/neo-preboot/resume.key` (tmpfs, root only, mode 0600), written by the unlock environment after every unlock while the
pass is unfinished, and shredded when the pass ends (and gone at power-off anyway). It is never on the disk, and the rest of neod
never reads it. Root on a running, unlocked host can read everything anyway, which is the same threat model as for every other
unlocked host.

You can restart or power off the host during the pass. The next boot asks for the password (as always), the unlock environment
puts it back for the pass, and the pass goes on where it was.

### 8. The recovery key (when the pass ends)

When the pass is done, the host adds the recovery key to keyslot 1 (this cannot be done before: LUKS refuses a new key while a pass
is unfinished), proves it opens the volume, writes it to `/etc/neo/preboot/recovery/recovery-key` (root only), shreds
`resume.key`, marks the step `encrypt-finished` and rebuilds the unlock image without the in-place tools.
**Until then there is no recovery key and no header backup.** Home asks for both afterwards:

```
sudo neo-unlock recovery-kit        # shows the recovery key once; print it, keep it off the box
sudo neo-unlock header-backup       # an encrypted copy of the LUKS header on the NAS
```

Do **not** make a header backup before the pass has ended and the recovery key exists: a copy of a half-finished header is no use.
`neo-unlock header-backup` refuses then. It asks the progress of the running pass, the last progress it wrote, the header of the
volume and the step record, and refuses when any of them says the pass is not over or cannot be read.

The password waits in memory (`/run/neo-preboot/resume.key`) until the recovery key is made. Memory can be swapped out, to the swap
file on the disk that is being encrypted: what is written there before the pass has reached that place is unencrypted until it does,
and an SSD may keep the old blocks.

If the pass has ended but no recovery key was made (a cut in the short window between the two), the host says so and names
`sudo neo-unlock passwd --recovery-key` as the way to make it. That command must work on a host in this layout without an existing
recovery key; it has not been tried on one. The finish service at the next boot completes the rest of the step.

## What a power cut does

Every step looks at what it finds and goes on from there. The step record on the ESP is replaced whole (written next to the old one,
synced, renamed), so a cut should leave the old line or the new one, never half of one. The unlock environment also takes up a
complete leftover `inplace.json.new` when `inplace.json` is missing or damaged (the FAT rename case); the running system does not:
if the record is lost on a running host, the hook stays dormant and the step is ignored until you arm it again.

The root partition is **not** always "plain and complete or LUKS". There are three windows in which it is something else, and the
next boot can only repair them, not skip them:

- **During `resize2fs`** (the split, or the shrink before the header): the file system is half moved and needs `e2fsck`. The unlock
  environment runs `e2fsck -fy` on re-entry and goes on, or refuses if that fails.
- **While the LUKS header is written** (`--init-only`): not measured, see the table.
- **During the pass:** the volume is LUKS, but its blocks are partly plain, partly encrypted, with a "hybrid" mapping in between.
  LUKS resumes it; nothing else should touch it.

| When the power goes | What the next boot does |
| --- | --- |
| Before the reboot of step 4 or 6 (the request is written) | The step runs at the next boot as planned. `inplace cancel` takes back a request for the encryption (step 5) that has not run; a split request is harmless and just runs. |
| During the split (file system shrink, partition table, copy of `/boot`) | The unlock environment sees the step record, checks the state against its plan and goes on: `e2fsck -fy` first, then the step that was open. Anything it does not recognise is a **refusal**: it writes `split-refused` with the reason into the record, and the host starts as it was (the exception after the `/boot` line is in `/etc/fstab` is under step 4). |
| After the split, before GRUB is on the new `/boot` | The old `/boot` is still in place and still works; the finish service does the rest at the next boot. |
| During the first encryption step (before the header exists) | The partition is still plain. If the step had begun (`encrypt-initializing`), the next boot repairs the file system with `e2fsck -fy` and asks for the password again; a failure that asking again cannot fix is an `encrypt-refused` and a plain boot. `inplace cancel` works only from `encrypt-requested` and `encrypt-refused`, not from `encrypt-initializing`. |
| While the LUKS header is being written | **Not measured** (the QEMU matrix of M7 covers it), and so is a cut that loses the disk's write cache. The backup is the plan for this window. |
| During the background pass | The next boot opens the volume (LUKS resumes an interrupted pass, which the QEMU kills of the spike showed on an idle machine), asks for the password as always, and the pass resumes. A file system check of the volume may report the orphan-file note; it is not an error. |
| After the pass, before the recovery key | The disk is encrypted and has no recovery key yet. The key was stored before it was added, so the step can repeat; `resume.key` (the password in memory) is gone with the power, so the host names `sudo neo-unlock passwd --recovery-key` (see step 8; not tried on a real host). |
| Between the recovery key and the step record | The next boot's finish service sees a finished pass and a recovery key and does the rest (markers, step record, image). No second key is added. |

A refusal is not a failure: it means the unlock environment found something it did not expect and left the disk as it was. It
holds for the checks made before the first write; once a step has begun, the host goes on from the open step instead. Read the reason
with `neo-preboot inplace status`. Do not print or paste the step record (`inplace.json`) into a chat, a ticket or a bug report: it holds the
hash of the one-time code, and a code you have pasted is a code you must replace (`inplace cancel`, then arm the request again).

What was tested, and what not: every shell step was run against stand-ins for the commands (`e2fsck`, `resize2fs`, `sfdisk`, `partx`,
`mkfs.ext4`, `cryptsetup`, `mount` and others) on a fake disk table, and a cut was simulated by stopping the script before or after
a chosen command, and by tearing the step record file (before the rename, after it, half written). That shows the control flow and the
order of the steps. It does not show what a real disk, a real kernel (`partx` re-reads), `resize2fs` on a real file system, GRUB on the
new partition or an SSD that loses its write cache do. QEMU process kills on an idle machine are the only cuts measured so far
(`install/preboot/SPIKE.md`). Take the backup seriously.

## What stays unencrypted, and the SSD caveat

- `/boot` (kernel, initramfs with the unlock program, GRUB) and the ESP stay readable, as on every encrypted host. They hold no data
  of yours: no password, no recovery key, no state. `docs/encrypted-state.md` ("What the disk shows without the password") lists what they do hold.
- **Old plaintext can stay in blocks that the SSD remapped.** An SSD moves data around (wear levelling, spare blocks); the in-place
  pass writes every block it can address, but not the ones the controller hides. After the pass, copies of old plaintext may
  still sit in such blocks and can be read by someone with a chip-off lab. **For full assurance use a new disk** (the move tool),
  and destroy or secure-erase the old one.
- While the pass runs, part of the disk is plain and part is encrypted. The host is as exposed as before until the pass ends.

## Taking it back

Before the reboot of step 6: `sudo neo-preboot inplace cancel` (it rebuilds the images without the unlock program). It works while
the step is `encrypt-requested` or `encrypt-refused` and the partition is not LUKS; it takes away the configuration and the record.
A host that already waits at the set-password prompt cannot run it (the system is not up): choose the password, or restart it more
than 24 hours after the request was armed, when the request is refused and the host starts plain.
After the split, `/boot` stays a partition of its own: that is harmless and needs nothing from you.
Once step 6 began (`encrypt-initializing` and on), `cancel` does not work, and once the header exists there is no way back except a
restore from the backup.

## For neod

`neo-preboot inplace status --json` prints the progress (`state`, `bytesDone`, `bytesTotal`, `rateBps`, `etaSeconds`, `at`) that the
Encryption card (Settings > Sign-in security) shows. The texts the card shows (the help with these commands, the progress line) are in
`packages/shared/src/encrypt-in-place-help.ts`.
