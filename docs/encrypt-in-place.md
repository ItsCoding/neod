# Encrypt this disk in place

For a host with **one SSD** (UEFI, GPT, Debian with `/` as plain ext4 on a partition of that SSD). The system stays where it is; neod splits
`/boot` off it, then encrypts the root partition **in place**, in two reboots and a background pass. A host with a second disk, or a new
one, should use the system move tool instead (it copies the system to a fresh encrypted disk and leaves the old one as it was). Both
paths end in the same preboot unlock environment: a small program in the initramfs that asks for the password (lock page, `ssh -p 2222`
or console) before the system starts.

It takes a person at the machine: a reboot, a password typed at the unlock page, `ssh` or the console, and a few commands.
There is no button in the panel for it. The Encryption card shows the commands.

**What you need first:** the host boots in UEFI mode; backups of every stack and VM and a copy of the neod database less than a day
old on a network share (the check refuses without them); at least 1 GiB of free memory; a swap *file*, not a swap partition; and the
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
- the unlock environment is complete (`sudo neo-preboot prepare` first, with your ssh key);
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
new `/boot`, rebuilds the images and only then removes the old `/boot` files from the root. Until it is done, the Encryption card
and `neo-preboot inplace status` say "boot split not finished". **`/boot` now shows as a mount of its own** (`findmnt /boot`) and
the old files under it are gone from the root file system.

Check that the host starts normally and that `sudo neo-preboot inplace check --root-part /dev/sda2 --for encrypt` is clean.

### 5. Encrypt (the request)

```
sudo neo-preboot inplace encrypt --root-part /dev/sda2
```

It repeats the check, then asks you to type `encrypt this disk in place`. It writes the unlock configuration
(`/etc/neo/preboot.conf`, layout `inplace`) and the step record, installs what the unlock environment needs (`neo-preboot ensure`)
and builds and pins the images. **It does not reboot and it does not touch the disk.** Changed your mind before the reboot?
`sudo neo-preboot inplace cancel` takes the request back.

### 6. Reboot (the encryption starts, you set the password)

The unlock environment does not find a LUKS volume but the plain partition of the request, so it asks for a **new disk
password** instead of an unlock password. Choose it in one of three places: the unlock page of this host in a browser,
`ssh -t -p 2222 <user>@<host>` (or the word `set-password` after it), or the console. 12 to 512 characters, typed twice; nothing
else is asked. The password is in no file of the disk, no argument list and no log.

Then, still before the system starts:

1. `e2fsck`, a shrink of the file system by up to 32 MiB (the LUKS header goes in that space), if it is not that small already;
2. `cryptsetup reencrypt --encrypt --type luks2 … --init-only --reduce-device-size 32m` (argon2id, 512 MiB of memory where the
   machine has it, 2 s). The header is written, the volume is active, and the system starts from the (so far only partly
   encrypted) volume.

### 7. The background pass

After that boot the system runs normally and `neo-preboot-reencrypt.service` encrypts the rest of the disk, in the background with
idle I/O priority. Roughly `data in use / 150 MB/s` (on slower disks and under emulation: about 45 MB/s, so 20 GiB take 8 minutes
there). The panel shows the Encryption card's bar; or:

```
sudo neo-preboot inplace status
sudo neo-preboot inplace pause     # stops after the current step; nothing is lost
sudo neo-preboot inplace resume
```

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

`header-backup` refuses while the pass is unfinished (a copy of a half-finished header is no use). Make it right after the pass.

## What a power cut does

Every step looks at what it finds and goes on from there. The step record on the ESP is replaced whole (written next to the old one,
synced, renamed), so a cut leaves the old line or the new one, never half of one. At every moment the root partition is either
plain and complete or LUKS; the in-place steps never leave a state that the next boot cannot recognise.

| When the power goes | What the next boot does |
| --- | --- |
| Before the reboot of step 4 or 6 (the request is written) | The step runs at the next boot as planned. `inplace cancel` takes back a request for the encryption (step 5) that has not run; a split request is harmless and just runs. |
| During the split (file system shrink, partition table, copy of `/boot`) | The unlock environment sees the step record, checks the state against its plan and goes on: `e2fsck` first, then the step that was open. Anything it does not recognise is a **refusal**: it writes `split-refused` with the reason into the record, and the host starts as it was. |
| After the split, before GRUB is on the new `/boot` | The old `/boot` is still in place and still works; the finish service does the rest at the next boot. |
| During the first encryption step (before the header exists) | The partition is still plain: the next boot asks for the password again and starts over (or refuses with `encrypt-refused` and boots normally). |
| In the few milliseconds when the LUKS header is being written | **Not measured yet** (the QEMU matrix of M7 covers it). The backup is the plan for this window. |
| During the background pass | The next boot opens the volume (LUKS recovers an interrupted pass by itself), asks for the password as always, and the pass resumes. A file system check of the volume may report the orphan-file note; it is not an error. |
| After the pass, before the recovery key | The disk is encrypted, the password is gone with the power. Run `sudo neo-unlock passwd --recovery-key` to make the recovery key. |
| Between the recovery key and the step record | The next boot's finish service sees a finished pass and a recovery key and does the rest (markers, step record, image). No second key is added. |

A refusal is not a failure: it means the host was not changed in a way the tool could not take back. Read the reason with
`sudo neo-preboot inplace status` and `cat /boot/efi/EFI/neod/inplace.json`.

Everything above was tested against a stand-in for every command with a power cut at every step (`tests/unit-scripts/`).
What a real SSD does when the power goes (lost write cache, reordered writes) is **not** covered by these tests; QEMU process
kills on an idle machine are the only cuts measured so far (`install/preboot/SPIKE.md`). Take the backup seriously.

## What stays unencrypted, and the SSD caveat

- `/boot` (kernel, initramfs with the unlock program, GRUB) and the ESP stay readable, as on every encrypted host. They hold no data
  of yours: no password, no key, no state.
- **Old plaintext can stay in blocks that the SSD remapped.** An SSD moves data around (wear levelling, spare blocks); the in-place
  pass writes every block it can address, but not the ones the controller hides. After the pass, copies of old plaintext may
  still sit in such blocks and can be read by someone with a chip-off lab. **For full assurance use a new disk** (the move tool),
  and destroy or secure-erase the old one.
- While the pass runs, part of the disk is plain and part is encrypted. The host is as exposed as before until the pass ends.

## Taking it back

Before the reboot of step 6: `sudo neo-preboot inplace cancel` (it rebuilds the images without the unlock program).
After the split, `/boot` stays a partition of its own: that is harmless and needs nothing from you.
After step 6 started encrypting, there is no way back except a restore from the backup.

## For neod

`neo-preboot inplace status --json` prints the progress (`state`, `bytesDone`, `bytesTotal`, `rateBps`, `etaSeconds`, `at`) that the
Encryption card shows. The texts the card shows (the help with these commands, the progress line) are in
`packages/shared/src/encrypt-in-place-help.ts`.
