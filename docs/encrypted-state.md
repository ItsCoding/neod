# Encrypted state

When the state lock is on, everything neod keeps of yours lives on an encrypted partition of the NUC's SSD: the neod database
and secrets, the stacks, Docker and its volumes, the VMs and their disks, Caddy's certificates, the DNS and tunnel
configuration, the home folders, the logs, the share mount points and the swap file. After a boot the NUC is locked until you
type the password. The one-time conversion
is done at the machine with the tools in `install/tools/state-lock/`.

## What it protects, and what it does not

It protects against one thing: someone who takes the NUC or its SSD while it is powered off finds none of your data, and no
names of your stacks, machines, shares or services.

It does not protect a running, unlocked NUC (root on it can read everything), against someone who tampers with the NUC and puts
it back, or the NAS shares (they stay as they are). The readable part of the disk holds Debian, neod's program files, Tailscale
and the lock page's certificate: it shows "a neod host with Docker and VMs", nothing more. The panel's name is in the
certificate transparency logs, because the lock page has its own certificate.

## After every boot

The NUC starts into the locked state. Only Tailscale, ssh, the lock page and a small DNS that answers the panel name run; the
house keeps its DNS, because every other name is forwarded upstream. Everything else waits for the password, neod Drop's
public service, its confined file process and the socket Caddy dials included (they start after the unlock, together with
neod; the Drop folders on this disk are part of the encrypted state, a Drop folder on a NAS share is not):

- Open the panel's address in a browser (LAN or Tailscale): the lock page asks for the password, shows progress, and sends
  you to the panel when neod answers. The recovery key works here too.
- Or over ssh or at the console: `sudo neo-unlock`. It asks for the password on the terminal. `sudo neo-unlock status` says
  locked, open, starting or ready.

Five wrong tries from one address in 15 minutes lock that address out for a while. Every try (time, address, ok or not)
is kept and shown after the unlock; Home flags failed tries that came before it.

The BIOS must be set to power on after AC loss, so a power cut ends at the lock page without anyone pressing the button. After
a power cut nothing is lost that was not lost without the lock: the NUC is locked again and waits for the password. Jobs that
were due while it was locked (backups, scans, update checks) run once after the unlock.

neod never reboots the NUC by itself while the lock is on. Auto-update installs what it can, then Home shows "reboot waiting"
until you press Reboot (unless a newer kernel is one that did not start or cannot start: then Home says that instead, see
`docs/updates.md`).

## If neo-unlock does not work

The lock page and `neo-unlock` both run neod's own node from `/opt/neo/current`. A release link that is broken after an interrupted update, a
node that does not start or a socket unit that failed leaves ssh working (it needs only the root), but neither of them opens the disk. Then
`cryptsetup` does it by hand, with sudo over ssh or at the console; this is exactly what the opener runs:

1. Find the partition: `sudo cat /etc/neo/state-lock.conf` shows `partUuid`.
2. Open it: `sudo cryptsetup open --type luks2 --allow-discards /dev/disk/by-partuuid/<partUuid> neo-state`. It asks for the password and takes it
   as typed. "Device neo-state already exists" means it is open already: go to step 3.
3. Start neod and everything that waits for the disk: `sudo systemctl start neo-unlocked.target` (`--no-block` returns at once; `sudo neo-unlock status`
   or `systemctl status neo-unlocked.target` shows how far it is).

With the **recovery key** instead of the password, `cryptsetup` must get the key in its plain form: the 56 letters and digits **without dashes or
spaces, in upper case**. The kit prints it as eight groups of seven with dashes; the dashes are for reading only (the lock page and `neo-unlock`
remove them for you, a bare `cryptsetup` does not). Run the same command as for the password (step 2) and type the plain form at the prompt `Enter
passphrase`: for `ABCDEFG-HIJKLMN-...` (eight groups) type the 56 characters `ABCDEFGHIJKLMN...` without the dashes. Always type it at cryptsetup's own
prompt, never as an argument and never piped in with `printf` or `echo`: a command line goes into the shell's history (a root shell writes
`/root/.bash_history` to the unencrypted disk when it ends, next to the volume the key opens), and an argument is visible in `ps`. The same goes
for the password.

Write the plain form next to the recovery key in the kit, so it is there on the day it is needed. If the disk still does not open with the right
password or key, the LUKS header may be damaged: see Header backups below.

## The recovery kit

The conversion shows the recovery key once. It is 56 letters and digits in eight groups of seven (case, spaces and dashes
do not matter). It opens the disk as the password does. Write it down and keep it somewhere that is not the NUC.

`sudo neo-unlock recovery-kit` prints it again (it asks for the password), together with the password of neod's own backup
repository and neod's recovery code; `--html` makes a page to print and `--new-neo-code` gives neod a new recovery code.
Without the kit, a lost password and a lost recovery key mean the data is gone: nobody can open the disk.

The key and the code are also kept inside the encrypted volume, so the kit can be printed again and so that a header backup
can follow a password change without typing them.

## Header backups

The part of the disk that holds the keys (the LUKS header) is backed up to the NAS backup share, encrypted with the recovery
key; Backups lists the copies. If that part of the disk is damaged, the disk cannot be opened without the copy.
`sudo neo-unlock header-backup` makes a new copy at once (it asks for the password). A copy is only counted when it was read
back from the share and compared; the older ones are deleted after that. Home asks for a copy when there is none, or when a
password change is not yet backed up.

`sudo neo-unlock restore-header <file>` puts a copy back while the NUC is locked; it asks for the recovery key.

## Changing the password

There is no button in the panel. On the NUC (ssh or console):

- `sudo neo-unlock passwd` asks for the old password and the new one twice. A new password has 12 to 512 characters and at most 900 bytes as the lock page
  sends it (UTF-8, a quote or a backslash counts twice), in Unicode normal form C: the same rule as in the conversion. It then makes a new
  header backup and deletes the old ones from the NAS: an old copy would still open with the old password and the recovery key.
- `sudo neo-unlock passwd --recovery-key` is for a lost password: the recovery key takes its place and you choose a new
  password (12 to 512 characters too). At every step two keys still open the disk.

The USB SSD of the conversion still holds a copy of your state under the password you chose then, and the raw header file of the disk, which
opens it with that password: wipe it once the converted NUC has run for a while, and always after a password change.

## If something is missing at unlock

The volume records the list of folders it was made with. A folder that is on the list and is not in the volume means
something was lost: neod does not start (it must never start on an empty database), nothing is bound, and the lock page and
`sudo neo-unlock` name the missing path. A folder a newer release added is created and noted.

## Going back

Before the conversion is final, `rollback.sh` on the live stick puts the old layout back from the USB volume
(it also works when the conversion stopped halfway, when the state is gone from the root and the USB volume is the only full
copy). After the USB volume has been wiped, there is no way back to the unencrypted layout except a
backup of your own.
