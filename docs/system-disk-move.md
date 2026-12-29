# Move the system to a new disk

**What is proven, and what is not.** In virtual machines (Debian 13, UEFI) the whole move runs, plain and encrypted: the copy, the
cut-over, the first start, a locked start with the unlock page, `finish`, the way back, and a power cut in the cut-over, in the first start
and in `finish`. `install/tools/system-move/MUST-PROVE.md` says for every point whether it passed, when, and what was not run again since the
tool was changed. **Not proven: any real computer.** Nobody has seen yet how a real firmware takes the new boot entry, how long the copy takes on real
disks, or how a real network card behaves in the unlock environment. So have a fresh backup that is on neither of the two disks, a
keyboard and a screen at the server for the first start, and a day on which it may be off. The old disk stays the way back.

This is the runbook for moving a running neod host to a new internal disk, and, in the same move, encrypting the whole system. It is for
the owner at the machine. Follow it in order. At every stop it says what you should see, what to do when it goes wrong, and how to go back.

The tool is `install/tools/system-move/move.sh`. It copies the running Debian to the new disk while everything runs, then again in a short
downtime, builds the boot chain on the new disk, and boots it once. **The old disk is not written to** except for the folder
`/var/lib/neo-move/`, the record `/etc/neo/system-move.json` and, at the cut-over, a hold-back marker and unit drop-ins. It stays the way
back for 7 days after `finish`. Then you erase it from the Disk app.

There are two modes:

- `--encrypted` (the one this runbook is written for): the new disk gets an ESP (1 GiB), `/boot` (2 GiB) and one LUKS2 volume that holds the
  whole system. A small unlock environment in the initramfs asks for the password before the system starts. See `docs/encrypted-state.md`.
- `--plain`: the same layout, with an ext4 root and no encryption. Every step below works the same, minus the Tailscale node, the password,
  the recovery key and the unlock. You can encrypt the disk later with `docs/encrypt-in-place.md`.

A host with a single SSD and no second disk uses `docs/encrypt-in-place.md` instead.

**Read this first.**

- **It has not been run on real hardware.** The steps were tested with stand-ins for the commands, on loop disks in a test container, and
  in emulated machines (QEMU). Real speeds, your firmware and your network card are not part of that. See "What cannot be proven
  beforehand". Be at the machine, with a keyboard and a screen.
- The tool never reboots by itself, and never guesses a disk. You name both disks. Every step that destroys something asks you to type an
  exact phrase. Anything else you type stops that step with nothing changed.
- A password is typed at the terminal. It is never put on a command line.
- Each stop (G0 to G4) is a separate go. Stop after any of them and nothing is lost.

## The stops

| Stop | What happens | Point of no easy return |
| --- | --- | --- |
| G0 | Put the release with the move tool on the host. | None. |
| G1 | You confirm the day and the checklist. Read-only checks. | None. |
| G2 | The encryption go: the Tailscale node, `neo-preboot prepare`, `check`, `prepare`, `copy`. | The new disk is erased. The old disk is untouched. |
| G3 | The downtime window: `cutover`, reboot, unlock, `finish`. | After `cutover` the old root is held back. `way-back` undoes it. |
| G4 | Erase the old disk, 7 days after `finish`. | **The way back ends.** |

## What you need

### The machine

- A host that runs Debian 13 from **one ext4 partition** of a GPT disk, booted with UEFI. `check` refuses LVM, RAID, an encrypted root, a
  swap partition, and any other local disk mounted below `/` (network shares are fine). A swap **file** is fine: it is made new on the new
  disk, never copied.
- Docker's images on the system disk. While they lie on a data disk (Disk > Drives, "Docker's images") `check` refuses: move them back
  first, and to the data disk again afterwards.
- Data disks of neod that are stopped (Disk > Drives). They are not part of the move, and the new system connects them again. A data disk is
  never taken as the new disk, also while it is stopped.
- A second internal disk, **empty**, with room for the used system plus 10 % plus 4 GiB (and at least 16 GiB) in its root, after the ESP
  (1 GiB), `/boot` (2 GiB) and 48 GiB left empty at the end as a wear reserve. The disk must report a serial number.
- **At least 2 GiB of RAM** for the encrypted mode. The unlock environment needs about 0.5 GiB while it waits (measured once, emulated),
  and the password check takes up to 512 MiB more for a moment. Less than that and the unlock can fail.
- A keyboard and a screen at the machine for the first boot from the new disk.
- Another device on the same network (a phone with a browser is enough) to try the lock page and `ssh`.
- Backups: every stack and VM has a successful backup less than 24 hours old, and the backup repository is reachable. The cut-over refuses
  without it.

### The tools on the host

`move.sh check` names every missing tool. On a plain Debian 13 you will need these packages:

```
sudo apt install attr dosfstools smartmontools efibootmgr rsync parted sqlite3 openssl cryptsetup-bin
```

(`attr` for `getfattr`, `dosfstools` for `mkfs.vfat`, `parted` for `partprobe`, `sqlite3` for the backup check.) For passwords with letters outside plain ASCII, `perl`
must be there too (the tool checks Unicode normal form C). `nvme-cli` is used by the erase on day 7; without it an NVMe drive is erased by
the weaker methods only (see G4).

### Your part

These are the things only you can do. They are the reason the move waits for you.

1. **A separate Tailscale node for the unlock environment.** While the disk is locked, the host's own Tailscale cannot run (it is on the
   encrypted disk). The unlock environment starts a second node of its own, named `<host name>-unlock`. Its key is the only Tailscale
   key that lies on the unencrypted `/boot`, so it must be able to do almost nothing:
   1. In the Tailscale admin console, open the access controls (the policy file) and add a tag and a rule. The tag may be owned by you.
      Members of your tailnet may reach the tag on ports 443 and 2222, and nothing else. The tag gets no rule of its own, so nothing can
      be reached **from** it:

      ```
      "tagOwners": {
          "tag:neod-unlock": ["autogroup:admin"],
      },
      "acls": [
          { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:neod-unlock:443,2222"] },
      ],
      ```

      Add these lines to your existing policy. Do not replace the policy with them.
   2. On the Keys page, make an **auth key**: tagged `tag:neod-unlock`, **not ephemeral** (the node is offline most of the time, and an
      ephemeral node would be removed), pre-approved if you use device approval, and valid for one use. A tagged node has no key expiry.
   3. Keep the key until G2. Do not paste it into a chat or a ticket.

   Skip all of this with `--tailscale off`. The unlock page and ssh then work on the LAN only.
2. **The recovery key.** The cut-over shows it once. You need something to write it on (paper), and a place that is not the host. A lost
   password together with a lost recovery key means the data is gone. Decide where it goes before G3.
3. **The BIOS setting "power on after AC loss".** (The words differ: "After Power Failure: Power On", "Restore on AC power loss".) An
   encrypted host stops at the unlock page after every power cut. Without this setting a power cut leaves it off. The tool only reminds you.
4. **Two numbers from the firmware.** The key for the one-time boot menu (your manual says; many Intel NUCs use F10) and where the firmware
   lists boot entries. If the new disk does not start, this is how you pick the old disk by hand.
5. **A window for the downtime**, and the other people on the network told. The panel, Docker stacks and VMs stop for the cut-over.

## G0: put the move tool on the host

Stage 80 of the installer puts `neo-preboot` on every host. The move tool is **not** installed into `/opt/neo`. It runs from the extracted
release tarball, in the folder of the release that is installed now.

1. Deploy the release that carries the move tool. The usual way (Settings > Updates, or `install.sh`) works. This is your go G0.
2. Extract the same tarball on the host. The folders are the ones `install/README.md` names for a deploy by hand:

   ```
   mkdir -p ~/.neo/deploy/neo-<version>
   tar -xzf neo-<version>-linux-<arch>.tar.gz -C ~/.neo/deploy/neo-<version>
   export MOVE="$HOME/.neo/deploy/neo-<version>/neo/install/tools/system-move/move.sh"
   ```

   Every command below runs `sudo bash "$MOVE" ...`. Set `MOVE` again in every new shell, after a reboot too. The version must be the one
   that runs: `finish` runs the `verify.sh` of this folder.
3. Look at the host:

   ```
   sudo bash ~/.neo/deploy/neo-<version>/neo/install/verify.sh
   sudo neo-preboot status
   ```

   `neo-preboot status` says `not an encrypted host (no /etc/neo/preboot.conf)`. That is right for now.

**Way back:** nothing was changed on the disks.

## G1: confirm the day

Nothing here changes a disk. Look at the machine and decide.

```
sudo bash "$MOVE" devices
```

It lists the disks (`lsblk` with NAME, SIZE, TYPE, TRAN, MODEL, SERIAL, FSTYPE, PARTLABEL, MOUNTPOINT). Find the old disk (the one with `/`)
and the new one (empty, no mount). Write down both **serial numbers**. The move names a disk by serial number and partition table id, never
by `/dev` name alone.

```
sudo bash "$MOVE" check --from /dev/sda --to /dev/nvme0n1 --plain --self-test
```

(Use your own device names.) You see lines that start with `ok:`, `note:` and `problem:`, and then `==> no problems.` or `==> N problem(s):
nothing was written, and nothing will be until they are gone.` It reads only. `--self-test` starts a short SMART self-test of the new
disk and waits up to 5 minutes for it.

The encrypted checks (the unlock environment) come after G2, because they need `neo-preboot prepare`.

The checks that will stop you, and what to do:

| Problem text starts | What to do |
| --- | --- |
| `/ is on ... not on a plain partition` | The root is on LVM, RAID or encrypted. This tool cannot move it. |
| `these local file systems are mounted below /` | Move that data onto the root file system first. |
| `the initramfs is built with MODULES=...` | Set `MODULES=most` in `/etc/initramfs-tools/initramfs.conf`. |
| `/etc/fstab names a disk by its device name` | Use `UUID=` in `/etc/fstab`. |
| `the swap ... in /etc/fstab is not a file` | Use a swap file instead of a swap partition. |
| `/etc/default/grub has a resume= setting` | Remove it. Hibernation does not move. |
| `smartctl does not report health PASSED` | Do not use that disk. |
| `the new disk ... holds data` | It is not empty. Check you named the right disk. Nothing will be written to it. If it is the right one, empty it first: the steps are below. |
| `/etc/fstab has lines for the new disk` | It is in use here. Empty it first: the steps are below. |
| `/etc/fstab has lines for a disk that is not here` | Without `nofail` this server and the new system both stop in emergency mode at their next start. Take the line out: steps 3 and 4 below. |

### Empty the new disk

Only when the new disk was in use until now. **This deletes everything on it.** What you still need has to be somewhere else first, and in a
backup: disks of machines (neod: the machine, Disks, move to the system disk), files, a Docker folder. The steps are for a disk that is mounted
at `/mnt/ssd`; use your own names. Do them in this order: a disk that was emptied while its line is still in `/etc/fstab` keeps the server
from starting.

1. Find the disk **by its serial number**, and write the number down:
   `lsblk -o NAME,SIZE,SERIAL,FSTYPE,UUID,MOUNTPOINTS`
2. Unmount it: `sudo umount /mnt/ssd`. When it is busy, something still uses it (`sudo fuser -vm /mnt/ssd`).
3. Take its line out of `/etc/fstab`, with a copy of the file first. The second command puts a `#` in front of the line, the third shows it:

   ```
   sudo cp /etc/fstab /etc/fstab.before-the-move
   sudo sed -i '\#[[:space:]]/mnt/ssd[[:space:]]#s/^/# /' /etc/fstab
   grep /mnt/ssd /etc/fstab
   ```
4. `sudo systemctl daemon-reload`, then restart once: `sudo reboot`. The server has to come up without the disk **before** you empty it. If it
   does not, the disk is still whole and the line can go back.
5. Look again which device has your serial number, its name may have changed: `lsblk -o NAME,SERIAL,MOUNTPOINTS`. Nothing of it may be
   mounted. Then empty it, each partition first and the disk last (here `/dev/sdb` with one partition):

   ```
   sudo wipefs --all /dev/sdb1
   sudo wipefs --all /dev/sdb
   lsblk -f /dev/sdb
   ```

   The last command shows the disk alone, with no partition and no file system. `check` is content with it now.

"Format" in neod's Disk app does not help here: it makes a new file system, and the disk is not empty again.

**Go for G1 when:** `check` reports no problems (a note that the backups are not fresh enough yet is fine now, not at G3), the day is fixed,
and you have the Tailscale key and a place for the recovery key.

**Way back:** nothing was changed.

## G2: the encryption go

From here the new disk is written. The old disk is not.

### 2.1 Prepare the unlock inputs

Put the Tailscale auth key into a file on the memory disk (`/run` is RAM) and read it from there. The file name goes on the command line. The key never does.

```
sudo install -m 0600 /dev/null /run/ts-unlock.key
sudo nano /run/ts-unlock.key
```

Paste the key, save, close. Then:

```
sudo neo-preboot prepare --tailscale host --ts-authkey-file /run/ts-unlock.key
sudo shred -u /run/ts-unlock.key
```

(`--tailscale off` for LAN only. Without the option it uses `host` when the host has its own Tailscale state.)

You should see, in this order:

```
==> the unlock environment accepts 2 ssh key(s) of user (0 skipped)
==> unlock network: eno1, dhcp
==> the unlock environment's Tailscale node neo-host-unlock joined the tailnet (its state is in /etc/neo/preboot/ts-unlock)
==> restarting neo once, so that it asks the gateway for the panel name's certificate
==> the lock page's certificate is in place
==> the inputs of the unlock environment are ready (tailscale: host). Nothing was written to /boot.
```

The exact numbers and names are yours. What each line means:

- **ssh keys:** the login user's public keys, each forced into the unlock menu. Only ed25519, ecdsa and RSA of 3072 bits or more.
  neod's own terminal key is left out. With no usable key it stops: `... holds no usable key of yours`. Add a key and run it again.
- **network:** the interface of the default route, DHCP or the static address of the host. A bridge (`br0`) is resolved to its physical port.
- **Tailscale node:** the node `neo-host-unlock` appears in your admin console, tagged `tag:neod-unlock`. It stops again at once.
- **certificate:** neod copies the panel name's certificate for the lock page. It needs the gateway with a panel name, and it waits up to 10
  minutes (`--wait-minutes` changes that). Without it: `no certificate copy in /etc/neo/unlock-tls after 10 minutes`. Fix the gateway and run the command again.

This is safe to run again. Nothing is written to `/boot`. The images are built later, in the new root.

In the admin console look at the node and the rule. From another tailnet device that is **not** the host, you cannot reach the node yet (it
is stopped). That is fine. You test it at G3.

**Way back:** nothing on any disk is changed except files in `/etc/neo/preboot/` and `/etc/neo/unlock-tls/`. Nothing reads them until
`/etc/neo/preboot.conf` exists. To undo the Tailscale part, delete the node `neo-host-unlock` in the admin console and revoke the key on
the Keys page.

### 2.2 Check, for the encrypted move

```
sudo bash "$MOVE" check --from /dev/sda --to /dev/nvme0n1 --encrypted --self-test
```

Now two more checks run: `neo-preboot prepare --check` (the unlock inputs) and `neo-unlock conversion-check` (the backup repository is
reachable for the header backup), and `dropbear-initramfs` (the ssh of the unlock environment) must be installed or available. If it is only available, the check says so
and the package is installed in the **new** root during the cut-over, never on this host.

**Go on when:** `==> no problems.`

### 2.3 Prepare the new disk

```
sudo bash "$MOVE" prepare --from /dev/sda --to /dev/nvme0n1 --encrypted
```

It runs the checks again, then asks, **before the first write**:

1. `Type exactly  <serial of the new disk>  to go on, anything else stops here:` Type the serial you wrote down. It is the name of the disk.
2. `Type exactly  encrypt the new disk  to go on, anything else stops here:`
3. `New password for the encrypted state (12 to 512 characters):` and `Again:`. A password of 12 to 512 characters, at most 900 bytes as the
   lock page sends it (UTF-8, a quote or a backslash counts twice), in Unicode normal form C. Choose it now, and write it down in a place of
   its own. This is the password you will type at every boot.

Then you see:

```
==> step 2: the new disk
    partitions: ESP /dev/nvme0n1p1, /boot /dev/nvme0n1p2, root /dev/nvme0n1p3
==> step 3: the file systems
==> step 4: the layout and the record
==> the new disk is ready. Next: move.sh copy (online; it can run again as often as you like).
    the recovery key is kept in /run/neo-move (a tmpfs) until the cut-over writes it into the new root; it is shown once, at the end of the cut-over.
```

The disk gets a GPT with three partitions: `neo-efi` (1 GiB, vfat), `neo-boot` (2 GiB, ext4) and `neo-root` (LUKS2 with argon2id, one ext4
inside). The last 48 GiB stay empty (the wear reserve, trimmed). The recovery key (keyslot 1) is made and kept in RAM only. It is not shown
yet.

**A new disk that held something before:** `prepare` discards it (TRIM). If that does not work, an encrypted move overwrites the whole disk
with zeros before it goes on (this can take hours; the system keeps running) and stops if that fails too. A discard that works does not
promise that the old data is gone, and the empty parts of the disk are never written afterwards: for a disk that held something secret,
erase it yourself first. Look with `lsblk -f` which device is the **new** disk (not the one `/` is on), then `sudo blkdiscard -z /dev/nvme0n1`
with that device. It refuses a disk in use. If it says `Use the -f option`, the disk still carries a file system or partition table: check
once more that it is the right disk and run the same command with `</dev/null` at the end. **Do not add `-f`:** it also switches off the
refusal of a disk in use, and would overwrite the running system.

**If the power goes or it stops midway:** the old disk is fine. Run `prepare` again. It says `an earlier run prepared ... Run prepare
--redo`. With `--redo` it asks `Type exactly  erase the earlier move copy  to go on` and starts over. A stop before the new partition table exists is picked up by a plain `prepare`.

A system that is itself the result of an earlier move (the record says `trial` or `kept`) refuses `prepare` until `--redo` is given, and then asks a second phrase,
`Type exactly  forget the last move  to go on`: the new record replaces the one that recognises the old disk of that move (its way back, its erase). Finish or erase
that move first unless you mean this.

**Way back:** nothing is lost. The old disk runs as before. The record on it says `preparing`. While the record names the new disk, the
Disk app does not offer to format it.

### 2.4 Copy while everything runs

```
sudo bash "$MOVE" copy
```

It runs the checks, mounts the new disk (it asks `Password of the new disk's volume (the one you set in prepare):`) and then:

```
==> step 3: pass 1, while everything runs
==> step 4: pass 1b (the same copy again, timed: the best predictor of the cut-over)
==> step 5: the manifest of this system, and of the copy (timed)
==> the copy is a snapshot of this moment: nothing was stopped. Next: move.sh cutover (stops neod for a few minutes).
    estimated downtime of the cut-over: about 12 minutes (9 to 15 minutes), measured on the live copy
```

(The minutes are an example.) Nothing is stopped. The copy is `rsync -aHAX -x` of `/` and of `/boot`; it leaves out the swap file, `/var/log`,
`/var/tmp`, the move's own folders and the old ESP (the new one is made fresh). **Run it again as often as you like**, for example the day before. Each pass copies only the changes. Run it
once more shortly before G3: the cut-over's final pass is then short.

The estimate is what you plan the window by. See "How long it takes".

**Way back:** nothing is lost, and nothing on the old disk changed. The record says `copied`.

## G3: the downtime window

Do this at the machine, or in a `tmux` session over ssh (`sudo apt install tmux`). An ssh that drops stops the script; every step below says
what a stop leaves.

Before you start:

- All backups are less than 24 hours old. Run them now if not.
- No neod job is running (`these jobs are running: ...` stops it).
- `sudo bash "$MOVE" status` says `==> next: move.sh copy (again, as often as you like), or move.sh cutover`.
- Everyone who uses the host knows it is down for the estimate, plus the unlock, plus a margin.

### 3.1 The cut-over

```
sudo bash "$MOVE" cutover
```

Steps, as you see them:

| Step | What you see | If the power goes now |
| --- | --- | --- |
| 1 | `==> step 1: the checks (backups younger than 24 hours are required now)`. It also downloads `dropbear-initramfs` for the new root. It asks `Password of the new disk's volume...` and then asks `Type exactly  stop neod and move  to go on` and lists the VMs and units that will stop. | Nothing changed. |
| 2 | `==> step 2: stopping the VMs and the units`. VMs get an ACPI shutdown; one that does not stop in 180 s ends the run with `these VMs did not shut down in time`, and everything started again. | The old disk boots as before. Run `cutover` again. |
| 3 | `==> step 3: the final copy (rsync --delete), services stopped` | The same. |
| 4 | `==> step 4: verifying the copy (...)`: a checksum list of every file of both sides. | The same. |
| 5 | `==> step 5: the boot chain of the new disk`: the `fstab`, the new swap file, the unlock images built in a chroot of the new root, GRUB without touching the firmware list, and the leak check. | The same. Nothing on the old disk was written but the run folder. |
| 6 | `==> step 6: the records, then the old system is held back` | The old disk boots **held back**. `move.sh status` says what to do. |
| 7 | `==> step 7: the firmware boot entries`, and the recovery key. | Run `cutover` again. It finishes steps 7 and the key. |

**If the run is killed without a reboot** (out of memory, a crash of the session), the new disk stays mounted. Run `cutover` (or `copy`)
again: it unmounts what the killed run left first. What the killed run had stopped stays stopped until a `cutover` gets through or you
reboot. Only one `move.sh` runs at a time (`another move.sh (or a program it started) is still running on this host`).

When it ends you see the recovery key in a box:

```
==============================================================================
 RECOVERY KEY of the new disk. It is shown ONCE. Write it down now and keep
 it away from this box: it opens the disk when the password is lost.

   ABCDEFG-HIJKLMN-OPQRSTU-VWXYZ23-4567ABC-DEFGHIJ-KLMNOPQ-RSTUVWX
...
```

**Write it down now.** It is 8 groups of 7 letters and digits. Then:

```
==> the cut-over is done. The old system is held back and stays the way back for 7 days after move.sh finish.
    BIOS: set "power on after AC loss" (the box stops at the unlock page after every power cut).
    next: reboot (sudo reboot). The firmware tries the new disk once (BootNext); if it does not come up, the next boot is the old disk, held back.
    on the new disk: check the apps, then move.sh finish. Way back: move.sh way-back. Until finish, a reboot returns to the old disk (BootNext was one trial boot only).
```

If the power was cut after the records and before the key was printed, the key was **not** shown (it lived in RAM). The script then says
so. Boot the new disk, unlock, and run `sudo neo-unlock recovery-kit`: it prints the key (it is also in the encrypted volume at
`/etc/neo/preboot/recovery/recovery-key`, root only). **Do not erase the old disk before you have it.**

If it stops with `LEAK: the canary is on ...`, a token that must only exist inside the encrypted volume was found on the ESP, `/boot` or the
reserve. The old disk is unchanged. The new disk must not be used. Do not go on. Run `prepare --redo` and tell the project.

If it stops with `the new disk cannot boot yet:` followed by a list, the boot chain is not right (the ESP stub, `grub.cfg`, the shim or the
image). The old disk is unchanged and its services start again. Fix the cause named and run `cutover` again.

**Way back (after step 6):** the old disk is held back, not changed. `sudo bash "$MOVE" way-back --confirm`, on the old disk. See "The way back".

### 3.2 Boot the new disk once

Make sure the BIOS setting is made. Then:

```
sudo reboot
```

The firmware tries the new disk **once** (`BootNext`). If it does not start, the next boot is the old disk again. You see GRUB, then the kernel, then the unlock
environment. On the screen:

```
neod is locked. Password or recovery key:
```

**Time it.** From the power button to this prompt is the "boot to the page" time. Under emulation it was 25 to 33 seconds. The real
firmware adds its own time.

Unlock with the way you want to try first. Try all three over time:

- **The lock page.** On another device, open `https://neo.<your zone>` (the panel name; the house DNS answers it while locked, if neod's
  DNS is on). The page says `neod is locked` and has an `Unlock` button. By IP address the browser warns about the name: that is expected.
- **ssh.** `ssh -t -p 2222 root@<host or tailnet name>`. The login is `root`, with your own key. It opens the unlock menu: type the
  password. Other words after the host name: `status`, `restore-header`, `shell` (a root shell in the unlock environment; type `exit` to return). `ssh` on port 22 is not
  up while locked.
- **The console.** Type the password at the prompt above.

Wrong tries: 5 per address in 15 minutes at the page, 20 from all network sources in 15 minutes. The console has no extra limit. All the
tries are kept and shown after the unlock.

You may also type the recovery key, with or without dashes.

**If it takes more than 3 minutes to show the prompt**, the network did not come up (the unlock environment waits for it). Use the console.
Nothing is wrong with the disk. Read the screen for a network driver message, power off, boot the old disk, and read "When it goes wrong".

**If the unlock says `The disk could not be opened. Try again.` with the right password**, the host may have too little memory.
See "Measure the memory".

After a correct password you see `Opened. Starting the system...`. The system starts from the encrypted disk. neod, Docker, the VMs and
Tailscale start as before.

**Until `finish`, a reboot goes back to the old disk.** The firmware entry for the new disk is used once. If you reboot before `finish`, or the power goes, the old disk (held
back) starts. Log in over ssh on port 22 and run `sudo bash "$MOVE" boot-new` to try the new disk again.

### 3.3 Measure the memory while locked

This is the one number nobody could measure for your machine. Do it at the first locked boot, before you unlock.

```
ssh -t -p 2222 root@<host> shell
cat /proc/meminfo
exit
```

Read `MemTotal` and `MemAvailable` (in kB). **Used = MemTotal − MemAvailable.** The limit the design allows is 512 MiB (524288 kB). One emulated run
gave 493 MiB with the lean image (about 77 MiB image size). Write both numbers down. If the used memory is over the limit, the host still
works if it has 2 GiB or more. Tell the project, with the numbers.

At unlock the password check needs the memory of its key slot (up to 512 MiB). `cryptsetup` lowers it to what the machine can do in
2 seconds. If the unlock fails with the right password and `dmesg` (via `ssh ... shell`) shows an out-of-memory kill, the box has too little RAM for this.

### 3.4 Check the new system

After the unlock, over ssh on port 22 or in the panel:

```
sudo bash "$MOVE" status
```

It says `==> this system runs on the new disk (record: role target, state trial, mode encrypted)` and `==> next: check the apps, then move.sh
finish (or move.sh way-back). Until finish, a reboot returns to the old disk: BootNext was one trial boot only`. It warns if the disk that `/` is on is not the one the record names.

Look at:

- the panel opens; Home has no critical item (an item about the unlock environment would be one);
- your stacks and VMs are running (`finish` lists the ones that ran before and do not now);
- Settings > Sign-in security > Encryption shows the disk as encrypted, and the unlock environment ✓ for the kernel that boots next;
- `sudo neo-preboot status` and `sudo neo-preboot check` (the second says `ok <kernel>`);
- Tailscale: the host is on its **old** tailnet IP and name.

Then make the **header backup**. Without it, a damaged header cannot be repaired:

```
sudo neo-unlock header-backup
```

It asks for the password and puts an encrypted copy on the NAS backup share. A copy only counts after it was read back and compared.

And try the recovery key now, at the prompt, with the dashes removed and in upper case (the form `cryptsetup` itself wants). It prints nothing and
returns 0 when the key is right:

```
sudo cryptsetup open --test-passphrase /dev/disk/by-partuuid/<partUuid from /etc/neo/preboot.conf>
```

### 3.5 Finish

```
sudo bash "$MOVE" finish
```

It runs `verify.sh`, `neo-preboot check`, checks that `/run/neo-preboot/opened` exists (this boot really went through the unlock
environment) and that every VM and stack that ran before the move runs now. A VM or stack you want off stays off with
`--accept-missing NAME,NAME`. Then:

```
Type exactly  finish the move  to go on, anything else stops here:
```

and it makes the new disk the permanent boot (the firmware entry `debian` on its ESP, plus the fallback path `EFI/BOOT/BOOTX64.EFI`), puts
the old disk second, and ends with:

```
==> the move is finished. The old disk stays the way back until <date, 7 days from now>.
    after that date: Disk > Drives > Erase the old system disk.
```

From now on a reboot starts the new disk and stops at the unlock page.

**Way back until the old disk is erased:** see below.

## The way back

At every stage, what undoes it. Nothing on the **old** disk is ever lost until you erase it at G4.

| Where you are | What to do |
| --- | --- |
| Before `prepare` | Nothing was changed. |
| `prepare` or `copy` (also cut) | Nothing was changed on the old disk. Stop. Run `prepare --redo` when you want to try again. |
| `cutover`, steps 1 to 5 | The old disk is as it was. Services are started again. Run `cutover` again when you want to. |
| `cutover` step 6 or 7 done, before the first boot of the new disk | The old disk is held back. Run `sudo bash "$MOVE" way-back --confirm` on it. |
| First boot of the new disk does not start | Power off, boot as usual: the old disk starts (held back). `ssh` in on port 22, then `sudo bash "$MOVE" status`. To try again: `sudo bash "$MOVE" boot-new`. To give up: `sudo bash "$MOVE" way-back --confirm`. |
| New disk runs, trial (before `finish`) | On the new disk: `sudo bash "$MOVE" way-back`. It asks `Type exactly  go back to the old disk  to go on`. Reboot. On the old disk: `sudo bash "$MOVE" way-back --confirm`. |
| After `finish`, before the old disk is erased | The same two commands. **Do not reboot again before `way-back --confirm`:** it puts the old disk first in the boot order again. Without it the next reboot goes to the new disk. |
| After G4 | There is no way back. The data is in your backups, and in the new disk. |

What `way-back --confirm` does on the old disk: asks `Type exactly  use the old disk again  to go on`, removes the hold-back, starts neod, Docker and the VMs,
deletes the firmware entry `neod new disk`, and says `==> this old disk is the system again.` **What changed on the new disk since the cut-over is not on the old one.** After a way back, the new disk still
holds the copy. `prepare --redo` erases it before you try again.

`move.sh status` on the old disk says `next: nothing; move.sh prepare --redo to try again` after a way back.

The tool trusts a firmware entry only when it points at the partition it has to start, not for its name: entries of an earlier try are replaced at the
next cut-over. When there is no right entry `neod old disk`, `way-back` says so and you choose the old disk in the firmware boot menu.

**Once the host is encrypted, do not roll neod back to a release from before preboot encryption.** Such a release cannot rebuild the unlock environment
and does not know the record of the move. A rollback by hand to one is refused.

## When it goes wrong

- **A step ended with `refusing: ...`.** It writes that and changes nothing in that step. Read the reason.
- **A step ended with `error: ... stopped unexpectedly`.** There is an error in the script itself. It did **not** finish. Do not go on as if
  it had. Run `sudo bash "$MOVE" status`.
- **Power cut or ssh dropped.** Run `sudo bash "$MOVE" status`. It says which step is next, and warns when the old root was held back and the
  record was not yet written (`move.sh cutover again`).
- **The first boot hangs with no page.** Wait 3 minutes (the network wait), then use the console. If nothing, power off and on. The old disk
  boots, held back. The usual reasons are the network card driver or its firmware not in the image, or DHCP not answering. Note the last lines on the
  screen.
- **The page works but the panel name does not resolve.** Your router does not use neod's DNS. Use the IP address and click through the
  certificate warning, or use ssh or the console.
- **Unlock works, `finish` says a VM or stack does not run.** Start it in the panel and run `finish` again, or accept it with `--accept-missing`.
- **Forgot the password.** Type the recovery key at the page, over ssh or at the console. Then `sudo neo-unlock passwd --recovery-key`.
- **The header is damaged** (the unlock fails with the right password and key): `docs/encrypted-state.md`, "Header backups".

## Day 7 (G4): erase the old disk

Wait until the date `finish` printed. `sudo bash "$MOVE" status` shows it: `the old disk stays the way back until <date>`. Home then shows
`The old system disk can be erased`. In the days before, use the host as usual and reboot it at least once, to see it come back to the unlock page.

Before you erase, check that you have:

- the **recovery key** on paper, tried at least once (`cryptsetup open --test-passphrase`, above);
- a **header backup** on the NAS (Backups lists the copies);
- a recent backup of every stack and VM;
- a kernel update that went through (`sudo neo-preboot status` shows the pinned kernel, `sudo neo-preboot check` says `ok`).

Then, in the panel: **Disk > Drives**, the card with the badge `Old system disk`, **Erase the old system disk…**. The dialog names the disk
(model, size, serial), tells you the way back ends, and lists the methods in the order it tries them. It stops at the first that works:

1. NVMe: format with user-data erase, then format with cryptographic erase (each only where the drive says it supports it). A drive
   that says a format reaches all of its namespaces is formatted only when it has room for one namespace.
2. A secure discard of every block (`blkdiscard --secure`).
3. A discard with zeros (`blkdiscard -z`): the drive does it where it has such a command, otherwise the kernel writes the zeros itself,
   with no progress figure. Like 4, it does not reach the blocks an SSD keeps aside.
4. A zero fill with `dd`. **This is the weakest:** an SSD keeps some blocks aside, and zeros do not reach them.

**Two firmware erases are left out on purpose.** A SATA drive's own secure erase (ATA security erase) needs a temporary password on the
drive: cut off by a power cut, the drive stays locked after it is powered again and can be neither read nor written, so no other method
could run and neod has no step that unlocks it. `nvme sanitize` leaves a drive refusing writes when it fails. neod has run neither on
real hardware, so it offers neither. **A SATA drive therefore gets methods 2 to 4 only**, and they may not reach the blocks an SSD keeps
aside.

**The drive's own format (1) has not been tried on a real drive yet.** The command was checked against the source of nvme-cli, not
against hardware. A method that fails goes to the next one, and the result names the one that worked. If the power fails while a drive
formats, it can refuse reading and writing until a format has finished: run the erase again. If neod no longer offers the drive, find
the name that carries its serial number (`lsblk -o NAME,SERIAL`; names can change between starts) and run
`sudo nvme format /dev/NAME --ses=1` on the host. Do not add `--force`: without it the program refuses a disk that is in use.

Type the device name (for example `sda`), confirm with your sign-in, and wait. A format of the drive takes minutes. A zero fill of a big
disk takes hours. At the end the dialog names the method that worked.

The tool refuses unless the record says `kept`, the 7 days are over, `/` runs from the new disk, and the old disk is the one in the record
(by serial number and table id). If you give the disk away, destroy it: the old system was stored there **unencrypted**.

## How long it takes

There is no measurement on the real machine yet. The numbers come from three places:

| Number | Where it comes from |
| --- | --- |
| `check` | Seconds. `--self-test` adds up to 5 minutes (a limit in the script). |
| `prepare` | Not measured. A minute or two is a guess: the layout, two argon2id key slots of about 2 s each, and the file systems. |
| `copy` | Not measured. The tool times pass 1, pass 1b and the two manifests and prints an estimate. Plan by that. The first pass is as long as reading the used part of the disk and writing it on the new one. |
| `cutover` downtime | A formula in `copy-lib.sh`: 120 s for VM shutdown (when a VM runs; up to 180 s allowed) + 1.2 × pass 1b + the manifest of the old system + the manifest of the copy + 300 s for the boot loader, the reboot and the unlock. The printed range is −25 % to +25 %. |
| Boot to the lock page | 25 to 33 s in five emulated boots (TCG, no real firmware), in `install/preboot/SPIKE.md`. |
| Password check at unlock | 4 to 5 s emulated, with 157 MiB of key slot memory. On the real host the key slot has up to 512 MiB and takes about 2 s by design (`--iter-time 2000`). |
| `finish` | Not measured. It runs `verify.sh`. |

Emulated numbers are not real speeds. If your result differs a lot, write it down and tell the project.

## What cannot be proven beforehand

All of these were tested in QEMU or with stand-ins. These are the things only the real machine shows:

- **The firmware.** How it treats boot entries, `BootNext` and `BootOrder`. Whether it keeps the entries `neod old disk` and `neod new disk`.
  Some firmware ignores or rewrites entries.
- **The boot-menu key** and what the menu looks like. Find it before the day.
- **NVRAM quirks.** A firmware that drops its entries after a power loss. The removable fallback path `EFI/BOOT/BOOTX64.EFI` is written
  by `finish` for that case.
- **The real network card in the image.** The image build fails if it finds no driver for the interface. It cannot know the driver loads
  on the real card, or that the card needs a firmware file.
- **The real tailnet.** The unlock node was proven against a test server (headscale), not against Tailscale itself. Your policy file may differ.
- **Real speeds.** Copy time, downtime, the speed of the unlock, the boot to the page, and the memory while locked (3.3).
- **A real power cut.** A power cut with data in the disk's write cache, and a power cut during `cryptsetup`. The tests killed the emulator.

## The plain move

With `--plain` everything above works the same, except:

- No Tailscale node, no `neo-preboot prepare`, no password and no recovery key. You type the serial of the new disk at `prepare`.
- The unlock does not exist. The first boot goes straight to the system.
- `finish` does not check the unlock environment.
- You can encrypt the new disk later in place (`docs/encrypt-in-place.md`): the layout is the same, with `/boot` already separate.
