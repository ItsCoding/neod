# Updating neod

Settings > Updates > neod looks at the project's releases on GitHub and installs a new one when you click Update now. You can also
upload a build file yourself. For the way a release is made and signed, see `docs/releasing.md` (written for maintainers); for what
the check sends out, see `docs/outside-connections.md`.

## Channels

A host follows one channel: **Release** (the default), **Beta** or **Nightly**. Beta also takes releases, and Nightly takes all
three. Moving to a less stable channel asks you to confirm. neod stays on the version it runs when the channel's newest build is
older; it never goes down by itself.

A nightly build is named after the release it comes before, for example `0.1.1-nightly.…`. By the version rules (semver) it sorts
**below** the release `0.1.1` and above the one before, and, inside the same `X.Y.Z`, between a beta and a release candidate:
`alpha` < `beta` < `nightly` < `rc`. So a host on the Nightly channel that runs `0.1.1-nightly.…` is not offered `0.1.1-alpha.N` or
`0.1.1-beta.N` (they are lower), only a `0.1.1-rc.N` or the release itself. After a switch from Nightly to Beta the host stays on
the nightly it runs until a release candidate or the release comes; the page says so ("behind") instead of offering a lower build.

## Skipping versions

You may skip versions: the newest build is offered, and it brings every earlier change of the database. (A release can ask for a
newer one first; then the page offers that one, and the newest after it.) The page shows the notes of the offered build and,
under **Also new since your version**, those of each release of your channel in between, newest first; one that fixes security
problems is marked **Security fixes**. The offer is shown first and these notes a moment later. They are checked like the
offered build's: what cannot be checked is listed as such, without notes, day or mark. What did not arrive is asked for again at
the next look.

The limits of that list:

- at most 20 versions; of the nightly builds only the newest three, with a count of the others (GitHub keeps only the newest few
  nightlies, so older ones are not counted);
- at most 8 KiB of one release's notes (a longer one is cut, and the page says so) and 48 KiB for all of them together (after
  that a version is listed with "Its notes are not shown here");
- only GitHub's newest 30 releases are read; when they do not reach back to your version, the page says there may be older ones;
- at most 20 seconds for loading them.

neod asks GitHub for these files whatever version you run, up to date or far behind, so GitHub cannot read your version from
which files are asked for, as long as the newest build can be installed over it. It does see your address, the architecture and
your channel (see `docs/outside-connections.md`).

## How keys work

neod installs only a build that is signed with a key this host trusts. There is no way to install an unsigned build, and no
"install anyway" button: a build whose signature does not match, or that was signed with a key the host does not know, is refused and
its notes are not shown.

- **The keys come with the release.** Two public keys are in every release: the release key (any channel) and a nightly key (valid
  for the Nightly channel only). The host keeps them in `/usr/local/lib/neo/update/keys/`, owned by root. Each update replaces them
  with the keys of the release it installs, so keys can be changed from one release to the next (a new key is shipped first, and
  the old one is dropped in a later release).
- **neod cannot add a key.** The Updates page has no place to paste one, and neither the panel nor an API token can add one. A key
  of your own, for example for a build you made on your own machine, is trusted only when someone with root on the host adds it:
  - Create `/etc/neo/update-keys.d/` as root (it does not exist by default; it must be owned by root and not writable by anybody
    else, and so must each file in it), and put the public key there as a real minisign 2 `.pub` file (SLH-DSA; an Ed25519 key is
    refused). A folder or file that neo or another user can write is ignored.
  - A key in this folder has **scope any**: it is valid for every channel, not only `local`. What a build may be called is decided
    by its version, not by the key: a build with a `local` version (`X.Y.Z-local.<time>.g<sha>`) is a local build, one with a
    release version is a release. So treat such a key like the release key: whoever holds its secret can sign a build that this host
    installs, whatever the channel says.
  - A build signed with it can be uploaded on the Updates page. The feed never offers a `local` build.
- **Look at the keys on the host:** `sudo neo update keys` lists the keys this host trusts.
- **The root helper checks again.** After neod has checked the signature, the version rules and the file hashes, the helper checks
  everything once more on a root-owned copy before anything is unpacked.

## What the keys do not protect against

The signature decides what may be installed; these limits are worth knowing. None of them lets a build that no trusted key signed
onto the host.

- **The nightly key only bounds what the feed offers.** The nightly key is valid for nightly builds only, and the version form is
  bound to the channel, so it cannot sign a release or a beta. But the root helper accepts any channel that a trusted key signed
  (it has to: an upload and the second box need that). So a nightly build can reach a host on the Release or Beta channel in three
  ways, and none of them is the feed of that host: (1) neod on that host is compromised and stages it by hand; (2) you upload it
  yourself on the Updates page; (3) another host on the Nightly channel passes it on to a second box. "Only hosts that chose Nightly
  are exposed to a leaked nightly key" is true for what hosts fetch by themselves.
- **A compromised neod can roll the host back.** Rolling back goes to any release that is still installed on the host, and the root
  helper switches to it, including the helper's own code. With a rollback without the database copy the helper does not compare
  the database migrations; only the panel refuses that. A rollback therefore is a bounded downgrade: to a build that a trusted key
  signed, and that is still on the disk. Keep only releases you are happy to run (`/opt/neo/releases/`).
- **A compromised neod can hold the host back.** It can stage an older build that is still newer than the one running, instead of the
  newest one, and so keep the host from the newest fixes. The host never installs a build below `highest.json` (the highest version
  it has ever installed), but it cannot know that a newer one exists.
- **The keys of an undone update stay.** An update replaces the keys with those of the release it installs. When the update is
  undone, the keys stay as the new release left them (they came from a build a trusted key signed).

## If an update does not stay up

After the switch the new release must answer on its health check. If it does not, the previous release comes back by itself and the
page says the update was undone and why. The database is put back from the copy made before the update only when the new release
had other database migrations than the old one; otherwise the database is left as it is, and the page says which. If going back
fails too, the page shows the command to run on the host: `sudo neo update rollback <version>` (with `--with-db` when the update
migrated the database).

**The automatic undo signs nobody out.** The copy it puts back was made minutes before, by the same update: your sign-ins,
approved browsers, API tokens and guests stay as they were.

**Signing in after a rollback with the database.** A rollback **you ask for** that puts a database copy back signs everybody
out in it before the release is switched, as a restore does: sign in again, approve each browser again **on the server** (with
the code its page shows, or the power button), make new API tokens, switch your guests on again, and confirm your passkeys for
outside. Every installed release is asked in turn to sign the copy out; when none can, neither the release nor the database is
changed. An undo that finds no copy made by its own update treats the older copy the same way, and the page says so. What the
run wrote is in `/var/lib/neo-update/install.log` (a run finished at boot: `journalctl -u neo-update-recover`).

**Things on a data disk come back first.** An older neod that does not know data disks (v0.1.0-beta.11 and older) puts its database from
before the update back and knows nothing of what you moved to a disk since: it would start an app on its old data or on none, would not
back up a machine whose disk is there, and would not know where Docker's images are. So **Roll back** is refused while something is on a
data disk that the database copy does not know. The page names it. Move machines (**Hardware** tab) and **Docker's images** (Disk >
Drives) back to the system disk first, and give Drop another place, or its files are not seen until neod is up to date again.

**An app whose data was moved has no way back to such a version.** Every move puts the data in a new volume, also the move back to the
system disk, and an older neod looks in the first one: it would find an old copy or nothing. neod refuses **Roll back** while you have
that app. The same goes for what you moved since the update to a neod that does know data disks. The command
`sudo neo update rollback` does not look at this: do not use it while something is on a data disk or after an app's data was moved.

An update that does not stay up still goes back by itself. On a server with data disks, when the new release had changed the database, the
page and Home then say not to deploy, update or change apps whose data was moved until neod is up to date again.

**Roll back** on the page goes back to the release the last update left, and asks you to type the version. Going back to
v0.1.0-beta.2 or older: first set every box and saved ssh server to one of the eight colours that release knows (see "Names and
colours" in `second-box.md`). Before you go back to v0.1.0-beta.12 or older, let new machines finish their first start: an older neod does
not know the CD with the hash of their password and leaves it in the machine until the next update.

## Debian security kernels

A new Debian kernel is a new package, so an ordinary upgrade keeps it back. Auto-update of the host (Maintenance > Auto-update)
installs it with the other security updates when the host item may reboot. Without that permission nothing of it is installed, and
the run says so. While one waits, the host's row in Maintenance says "a security kernel waits" and Home counts it with the waiting
security updates. **Install** in Maintenance leaves it out: auto-update installs it only when the host is set to update by itself
and may reboot; otherwise `sudo apt upgrade` installs it, and it runs after the next reboot. A kernel that is held back (see below)
is said as "a security kernel is held", with the reason, on Home, in the row, on the host's screen, in the run summaries and to the
Assistant.

Only the kernel that your installed `linux-image-<architecture>` package (also `cloud` and `rt`) asks for is installed, and only when
it comes from Debian's security archive. Other kernels stay yours to install, with `sudo apt upgrade`; neod never installs them.
When Debian's main archive has a newer one (a point release), the host's row says "a newer kernel waits: sudo apt upgrade". It does
not count as a security update and Home raises no warning for it. Where the security archive has a newer kernel than yours
underneath it, the line says "a newer kernel with security fixes waits". The security kernel is also left alone, with a sentence
that says why, when a package is on hold, an earlier installation did not finish (or another one is running), the computer builds its own
kernel modules (dkms), `/boot`, the EFI partition (systemd-boot) or the system disk is too full, or installing it would remove or
add anything else.

The older kernels stay installed. If the new one does not start the computer, pick the older one in the boot menu. That choice holds
for one start: the next one takes the new kernel again unless you change the boot menu's default (`GRUB_DEFAULT` in
`/etc/default/grub`, then `sudo update-grub`). Removing the new kernel with apt takes the `linux-image-<architecture>` package with
it, and no further kernels would arrive. neod never removes a kernel; `sudo apt autoremove` keeps the running kernel and the newest
other one.

While this computer runs an older kernel than one that was already installed at the last start, auto-update does not reboot it, for
whatever reason a reboot is wanted: updates are still installed, neod does not ask you to reboot, Home and the run say which kernel
runs, and the Restart button stays yours. This ends when you reboot into the newer one, or when a still newer kernel is installed.
With the default pinned to an older kernel this stays so after the next one; remove the pin to get automatic restarts back.

The same holds while a newer kernel has no initramfs: Home says not to reboot. `sudo dpkg --configure -a` finishes an interrupted
installation; if the initramfs is still missing, `sudo dpkg-reconfigure linux-image-<version>` builds it. It also holds while neod
cannot list `/boot` (a stock Debian lets everybody list it), because it cannot tell then what the next start would use.
`sudo chmod 755 /boot` allows it again; where `/boot` is a FAT partition, that changes nothing, so set `umask=0022` for it in
`/etc/fstab` and mount it again.

You restart the server in Settings > Power & services, or with Restart… on Home and in Maintenance: the same dialog, which says what
stops (`docs/power-logs.md`). With the encrypted state the kernel is installed and the reboot waits for you. A second server gets no package updates through neod,
and neod never reboots it by itself.

The switch "automatic security updates" in Settings > Updates is Debian's `unattended-upgrades`: it installs security kernels by
itself, whatever the auto-update item may do, and never reboots.

## When the browser update cannot be used

If no trusted key is left, or the update itself is broken, extract a release you checked by hand (compare its signature on another
machine with `minisign -V`, see `docs/releasing.md`) and run its `install/install.sh` as root. That path needs no key and no neod; see
`install/README.md` (Upgrade).
