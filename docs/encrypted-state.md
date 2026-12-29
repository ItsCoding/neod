# Encrypted system disk

With disk encryption on, the **whole system** of the host lives in one encrypted volume: Debian, neod, its database and secrets, the
stacks, Docker and its volumes, the VMs and their disks, the home folders, the logs and the swap file. After a boot the host stops
in a small **unlock environment** and waits for the password. When you give it, the system starts from the opened volume.

There are two ways to get a host there:

- **A new disk:** `docs/system-disk-move.md` copies the running system to a fresh encrypted disk and keeps the old disk as the way back for 7
  days. Use it when the host has a second disk, or you are getting a new one.
- **The disk it has:** `docs/encrypt-in-place.md` encrypts the single SSD in place, in two reboots and a background pass.

Both end in the same unlock environment, described here.

## What it protects, and what it does not

It protects against one thing: someone who takes the host or its disk while it is **powered off** finds none of your data, and no names of
your stacks, machines, shares or services.

It does not protect a running, unlocked host (root on it can read everything). It does not protect against someone who tampers with the
host and puts it back (the unlock program is not signed or measured: Secure Boot is left as the firmware has it). It does not protect the
NAS shares: they stay as they are.

## What the disk shows without the password

Outside the encrypted volume the disk holds only two small partitions: the EFI system partition and `/boot`. In plain words they hold:

- Debian's boot loader (GRUB), the kernels, and for each kernel an **initramfs image**: the small system that asks for the password.
- Inside each image, only what the check list in `install/preboot/allow-list.txt` allows:
  - neod's own `node` program and the few files of the unlock page, the ssh menu and the console prompt;
  - `cryptsetup`, and when you use them `tailscaled` and `dnsmasq`;
  - the **public** ssh keys of the login user (every key is forced into the unlock menu), and the unlock environment's **own** ssh host key
    (not the host's real one);
  - the network settings of the unlock (interface, and address, gateway and DNS when static);
  - the panel name's **TLS certificate and its private key**, for the lock page;
  - the **state of the separate Tailscale node** of the unlock environment (below);
  - the DNS settings that forward the panel name while locked, when neod's DNS is on;
  - the identifier (UUID) of the encrypted partition.
- Never in an image: the recovery key, `neo.env`, neod's database, the files of `/var/lib/neo`, the names of stacks, VMs or shares, the
  home folder, the host's real ssh host keys, the host's own Tailscale key. `neo-preboot check` looks for every one of them in every image
  and fails the image when it finds one.

Someone who holds the disk can therefore see that this is a neod host, the panel name (it is in the certificate transparency logs
anyway), your public ssh keys, the unlock node's Tailscale key and the panel certificate's key. What that allows, and what to do, is under "Box stolen or lost".

## After every boot

The host starts into the unlock environment. Nothing else of the host runs: not neod, not Docker, not the VMs, not `sshd` on port 22, not the
host's own Tailscale. What runs:

- the **lock page** at the panel's name over https (port 443), on the LAN and over Tailscale;
- **ssh on port 2222** (a separate server with its own host key and only your keys);
- the **console** prompt;
- a small **DNS** that answers the panel name, and forwards every other name upstream, so the house keeps its DNS (only when neod's DNS is on);
- the **separate Tailscale node** `<host name>-unlock`.

You unlock in one of three ways. All three ask for the **password or the recovery key**, and all three reach the same program:

- **The lock page.** Open the panel's address in a browser. The page says `neod is locked`. Type the password. The page shows progress and
  sends you to the panel when neod answers.
- **ssh.** `ssh -t -p 2222 root@<host>`. The login is `root`, with one of your keys. The menu is forced: it asks for the password. After
  the host name you can write `status` (shows the state), `restore-header` (below) or `shell` (a root shell in the unlock environment).
- **The console.** At the screen and keyboard: `neod is locked. Password or recovery key:`.

The recovery key may be typed with or without dashes. A wrong try says `Wrong password or recovery key.`.

**Tries.** Five wrong tries from one address in 15 minutes lock that address out at the page. Twenty wrong tries from all network
sources together (page and ssh) in 15 minutes stop every network try for 15 minutes. The console has no extra limit: the password check
itself takes about two seconds. The counters live in memory: a power cycle resets them. Every try (time, address, ok or not) is written
down and shown after the unlock in Settings > Sign-in security > Unlock log. Home flags failed tries that came before the unlock.

**Memory.** The host needs **at least 2 GiB of RAM**. The unlock environment holds about 0.5 GiB while it waits (one emulated measurement:
493 MiB; the move runbook has you measure it on the real host), and the password check needs the memory of the key slot, up to
512 MiB, for a moment. The key slot memory is a ceiling that `cryptsetup` lowers to what the machine can do in 2 seconds; do not count on 512 MiB on every machine.

**Reboots stop at the unlock page.** That is the point. After a power cut the host is off until someone unlocks it: set the BIOS to
**power on after AC loss**, so that it at least reaches the page without anyone pressing the button. Nothing else is lost that would not be lost
without the encryption. Jobs that were due while the host was locked (backups, scans, update checks) run once after the unlock.

neod never reboots an encrypted host by itself. Auto-update installs what it can, then Home says that a reboot is waiting until you press
Restart (unless a newer kernel is one that did not start or cannot start: then Home says that instead, see `docs/updates.md`). The dialog
tells you that the system waits for the password afterwards and how to type it from where you are now; the page then makes way for the
unlock page by itself (`docs/power-logs.md`). A reboot is refused while the unlock environment of the kernel that boots next is not
complete (below).

## If the unlock does not work

The page, ssh and the console are the same program. If the page does not load, try ssh. If ssh does not work, use the console. If the
network does not come up, only the console is left; the unlock environment waits for the network for a while and then goes on, so give it
3 minutes.

If nothing opens the disk, but you have the password or the recovery key, boot a Debian live system from a USB stick and open the volume by
hand. The partition is the one that `/etc/neo/preboot.conf` names by `partUuid`. You cannot read that file from the stick, so write the
partition UUID down with the kit (`sudo neo-preboot status` shows it as `partition:`; on the stick, `lsblk -o NAME,PARTUUID,FSTYPE` lists
the partition with the type `crypto_LUKS`):

```
sudo cryptsetup open --type luks2 --allow-discards /dev/disk/by-partuuid/<partUuid> neo-root
```

It asks for the password. With the **recovery key**, `cryptsetup` must get the key in its plain form: the 56 letters and digits **without
dashes or spaces, in upper case**. The kit prints it as eight groups of seven with dashes; the dashes are for reading only (the lock page,
ssh and the console remove them for you, a bare `cryptsetup` does not). Type it at `Enter passphrase`. Always type it at cryptsetup's own
prompt, never as an argument and never piped in with `printf` or `echo`: a command line goes into the shell's history, and an argument is
visible in `ps`. The same goes for the password. Write the plain form next to the recovery key in the kit.

If the disk still does not open with the right password or key, the LUKS header may be damaged. See "Header backups".

## The recovery kit

The move (or the in-place pass) makes a recovery key and shows it **once**. It is 56 letters and digits in eight groups of seven. It opens
the disk as the password does. Write it down and keep it somewhere that is not the host. Without the kit, a lost password and a lost
recovery key mean the data is gone: nobody can open the disk.

`sudo neo-unlock recovery-kit` prints it again (it asks for the password), together with the password of neod's own backup repository and
neod's recovery code. `--html` makes a page to print, and `--new-neo-code` gives neod a new recovery code. Home says "Write down the recovery
key" until you have run it once.

The key and the code are also kept inside the encrypted volume (`/etc/neo/preboot/recovery/`, root only), so the kit can be printed again
and so that a header backup can follow a password change without typing them. That folder is never copied into an image.

## Header backups

The part of the disk that holds the keys (the LUKS header) is backed up to the NAS backup share, in the folder `neo-luks-header`, encrypted
with the recovery key. Backups lists the copies. If that part of the disk is damaged, the disk cannot be opened without a copy.

`sudo neo-unlock header-backup` makes a new copy at once (it asks for the password). A copy only counts when it was read back from the
share and compared; the older ones are deleted after that. Home asks for a copy when there is none, or when a password change is not yet
backed up. On a host that is still being encrypted in place there is no copy until the pass is done. The copies of encrypted data
disks are in a folder of their own, `neo-disk-headers` (`docs/disk.md`).

**Restore** is done in the unlock environment, with the system not running. It cannot be done from the running system
(`neo-unlock restore-header` says so). Get the copy from the NAS share to a machine you can ssh from (its name is
`neo-luks-header-<date>-<time>.bin.enc`), then:

1. Reboot the host and **do not unlock** it.
2. Send the copy in: `ssh -p 2222 root@<host> restore-header < neo-luks-header-<date>-<time>.bin.enc`. It says `Header copy received`.
3. Run `ssh -t -p 2222 root@<host> restore-header`. It asks for the **recovery key**, tells you what a restore replaces, and wants
   `restore the header` typed. After it says `The LUKS header is restored. Now unlock the disk.`, unlock as usual.

After a restore only the passwords and recovery key that were valid when the copy was made open the disk.

## Changing the password

There is no button in the panel. On the host (ssh or console, after the unlock):

- `sudo neo-unlock passwd` asks for the old password and the new one twice. A new password has 12 to 512 characters and at most 900 bytes as
  the lock page sends it (UTF-8, a quote or a backslash counts twice), in Unicode normal form C. It then makes a new header backup and
  deletes the old ones from the NAS: an old copy would still open with the old password and the recovery key.
- `sudo neo-unlock passwd --recovery-key` is for a lost password: the recovery key takes its place and you choose a new password. At every
  step two keys still open the disk.

## Kernel updates and the pin

Every kernel has its own initramfs image with its own unlock environment. `initramfs-tools` builds it, so every kernel update and every
`update-initramfs` rebuilds it. After each build a check runs the image against the list of what it must and must not contain. GRUB
then boots **the newest kernel whose image passed the check**, and never one that failed.

- `sudo neo-preboot status` shows the cipher, key slots, the pinned kernel and the result for each image.
- `sudo neo-preboot check` checks every image (`ok <kernel>` or `problem <kernel>` and what is missing).
- `sudo neo-preboot refresh --now` rebuilds the images (also done when ssh keys, network, certificate, Tailscale node or DNS settings
  change, when neod updates or is rolled back, and daily). The Encryption card in Settings > Sign-in security has the same as **Rebuild now**.
- `sudo neo-preboot pin` moves the GRUB default to the newest good image.

**Removing an ssh key** (from `/etc/neo/preboot/authorized_keys`, or by `neo-preboot prepare` after you removed it from your login's keys)
rebuilds every image at once; the hour in which other changes wait does not apply. Until the build has finished, a power cut boots an image
that still takes the key. An image that cannot be rebuilt is not picked by GRUB as long as another one passes; if none does, the warning says
so, the reboot buttons refuse, and the box keeps booting the image it had, which may still take the key.

A computer **without** disk encryption gets the three boot scripts in its initramfs the next time that is rebuilt (`initramfs-tools` copies
every script, whatever the hook does). Each of them ends at once without the unlock environment.

If a build fails (for example because no ssh key is left, or the network driver was not found), the old image stays and GRUB keeps booting
it. The failure and what was missing are written to the check results (`sudo neo-preboot status`), Home shows **"The unlock environment is not
rebuilt: do not reboot"** and the reboot buttons refuse: the old image would still unlock, but it no longer matches this system.
Fix the cause and run `sudo neo-preboot refresh --now`; a build whose images pass the check clears the failure. A rollback of neod
shows the same while the images are built again. If no image of the kernel that boots next passed the check, Home shows **"The unlock
environment is incomplete: do not reboot"**: a host whose images are not whole would need a keyboard at the box after a reboot.

A build that finishes with an image which then fails the check counts as a failed build in the same way, whether a refresh or a system update
(apt) built it: the reason is recorded, **Rebuild now** reports it with what is missing, and the reboot is held back, also when an older
kernel's image is still good. The hold ends when every installed kernel has an image that passes and was built after the failure; `refresh`
builds each kernel on its own (one that cannot be built does not stop the others) and also creates an image that a failed first build never
wrote. A verdict counts only for the image it was made of. Only the images of installed kernels are checked: an `initrd.img-*` without a
kernel of that name is named as ignored, and `.new`, `.bak` and `.dpkg-*` files are left alone. A refresh and an update of the system (apt)
never write an image at the same time: the builds take one lock (`/run/neo-initramfs-build.lock`, taken by
`/etc/initramfs-tools/conf.d/neo-preboot.conf`), so one waits for the other.

## The separate Tailscale node

While the host is locked, its own Tailscale cannot run: its key is on the encrypted disk. So the unlock environment brings up a **second
node**, named `<host name>-unlock`, with its own key. It carries the tag `tag:neod-unlock`. Your access rules let your devices reach that tag
on ports 443 and 2222, and nothing else; nothing can be reached from it. After the unlock it stops. The host's own node starts with its own
key, with the same name and address as always.

You make the tag, the rule and a single-use auth key once, in the Tailscale admin console. `docs/system-disk-move.md` ("Your part") has the
lines. `sudo neo-preboot prepare --tailscale host --ts-authkey-file <file>` makes the node and stores its state under
`/etc/neo/preboot/ts-unlock/`, from where it goes into the images. `--tailscale off` leaves the node out: the page and ssh then work on the
LAN only. The node writes no logs to Tailscale (`TS_NO_LOGS_NO_SUPPORT=true`). `docs/outside-connections.md` lists the connection.

The node's key lies on the unencrypted `/boot` by design. That is why it has almost no rights.

## Box stolen or lost

The disk is encrypted, so the data is not readable. What the thief **can** use from `/boot` is the unlock node's key and the panel
certificate's key. Do this:

1. **Remove the unlock node** `<host name>-unlock` in the Tailscale admin console (Machines), and revoke its auth key on the Keys page.
   Then the node cannot come back online. The host's own node key was never on `/boot`, but remove that node too if the box is gone for good.
2. **Revoke the panel certificate.** The certificate and its private key are readable on the disk. Ask the certificate authority (Let's
   Encrypt) to revoke the certificate for the panel name, and let the gateway get a new one. neod has no button for this: any ACME client can
   revoke it.
3. Change the passwords the box could have used, and rotate the secrets of services it reached: they were in the encrypted volume, so only
   when you fear that the disk was opened (a password that was in someone's hands).
4. If the old disk of a move still exists, and it is not yet erased, treat it as the stolen one: it holds the old system **unencrypted**.

## If something is missing

neod checks that its state is whole when it starts. A host whose encryption settings (`/etc/neo/preboot.conf`) cannot be read is treated
as encrypted: Home shows an error and says not to reboot until the file is fixed, and the reboot is refused.

## Going back

An encrypted disk made by the move has the plain old disk as its way back, for 7 days after `finish` (`docs/system-disk-move.md`, "The way
back"). After the old disk is erased, there is no way back to the unencrypted layout except a backup of your own. A disk encrypted in place has no way back once its header exists
(`docs/encrypt-in-place.md`, "Taking it back").

neod used to have another lock, with a readable system partition and an encrypted state partition, converted from a USB stick. It was never
switched on for any host and is retired. A host that still has `/etc/neo/state-lock.conf` is out of scope for the move.
