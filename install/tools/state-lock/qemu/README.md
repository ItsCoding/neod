# QEMU harness for the encrypted-state conversion (E3b)

A Debian 13 amd64 VM stands in for the host and a second Debian VM for the NAS; the conversion tools (`install/tools/state-lock/*.sh`) run
inside them, the real `cryptsetup`, `parted`, `mkfs`, `wipefs`, `systemctl` and `restic` only inside the guests or the live ISO guest, never on the
Mac. The results of the runs are in `install/tools/state-lock/qemu/MUST-PROVE.md` (one line per item) and in the E3b report.

Everything the harness writes (images, downloads, logs, scratch disks) lives under `$NEO_QEMU_CACHE`
(default `~/git/neo-os/.superpowers/qemu-cache`), outside the repository; nothing is ever committed. Keep it below 45 GB
(`disks.sh list` shows the size; `disks.sh drop TAG` and `disks.sh fresh` give space back).

## What it looks like

| Piece           | How                                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine         | `qemu-system-x86_64 -machine q35 -accel tcg -cpu max` (no KVM on an Apple-silicon Mac), 4 CPUs, 4 GB, UEFI (`edk2-x86_64-code.fd` from Homebrew QEMU, a variable store per VM)            |
| Main disk "NUC" | a sparse qcow2 of 120 GiB on virtio-scsi (`/dev/sda`, serial `NEOSSD000001`): the Debian genericcloud image grown by cloud-init, then the stock kernel (the cloud kernel has no USB)      |
| "USB" disk      | a separate 16 GiB qcow2 on an xhci `usb-storage` (`lsblk TRAN=usb`, serial `NEOUSB000001`); `--usb2` adds a second one                                                                    |
| Network         | user-mode networking with ssh on `127.0.0.1:2222`, the lock page on `127.0.0.1:8443` (to `10.0.2.15:443` in the guest); a second NIC joined to the NAS VM by a socket (`192.168.77.0/24`) |
| NAS             | Debian VM with an NFS server (v3 and v4) exporting `/export`; the NUC mounts it as `secretshare` (`mnt-neo-secretshare.mount`)                                                            |
| Console         | the serial port is TCP `127.0.0.1:(ssh port + 1000)`; `console.exp` types commands into it (the live ISO boots to a root shell there)                                                     |

## Order

```sh
bash setup.sh                 # image + SHA512SUMS check, ssh key, cloud-init seed, UEFI vars, golden disks
# first provisioning (once): boot the golden disk with run.sh start neo-host ... --seed, then
bash vmssh.sh neo-host --script guest/provision-base.sh       # stock kernel, tools; the guest reboots
bash vmssh.sh neo-host --put .../neo-<version>-linux-amd64.tar.gz /home/user/   # a release built by build-all.sh (install/release/build.sh)
bash vmssh.sh neo-host --script guest/swap-release.sh neo-<version>-linux-amd64.tar.gz
bash vmssh.sh neo-host --script guest/install-neo.sh          # install.sh --allow-tcg --no-tailscale --no-cloudflared ...
bash vmssh.sh neo-host --script guest/owner-setup.sh          # owner, API client
bash vmssh.sh neo-host --script guest/provision-neo.sh        # share, repository, stacks, machine, backups
bash scenarios.sh checkpoint ...                         # then copy the overlays to provisioned-nuc / nas-provisioned
bash build-all.sh                                        # release + live ISO from the SAME commit (the stick refuses another release)
bash scenarios.sh fresh && bash scenarios.sh phase1 && bash scenarios.sh convert && bash scenarios.sh locked && bash scenarios.sh unlock
```

Waits are scripts (`wait-for.sh FILE REGEX`, `vmwait.sh VM FILE REGEX`, `run.sh wait-ssh`); a power cut is `run.sh kill neo-host` (SIGKILL).

## A SATA SSD layout (E3b fix round 1, review 14)

The first runs used the Debian cloud image's layout (root = partition 1, virtio-scsi). A typical small computer has a **SATA M.2 SSD** `/dev/sda` (512 GB class): partition 1 =
vfat `/boot/efi` (sectors 2048 to 2000895), partition 2 = the ext4 root (from sector 2000896 to the end of the disk), `lsblk -D`: granularity 512 B, max 2 G, DISC-ZERO 0. So:

```sh
bash relayout.sh                                  # copies the provisioned host onto a blank 120 GiB disk with that layout (scaled: same order, numbers, start sectors, UUIDs)
export NEO_QEMU_NUC_BASE=provisioned-nuc-layout.qcow2 NEO_QEMU_SATA=1      # disks.sh fresh and run.sh start use them: the main disk is an AHCI SATA SSD (ide-hd, rotation_rate 1, TRIM 512 B)
```

The conversion's root is then `${SSD}2` and the new partition number 3 (scripts/convert-layout.txt, convert-cut5.txt, after-cut5.txt, rollback-statepart.txt). The zero steps
of E3b fix round 1 (scrub of the root in step 4, zeros over the new partition in step 5) write real zeros: with `detect-zeroes=unmap` QEMU turns them into unmapped clusters, so the
qcow2 does not grow, and a raw scan afterwards (guest/name-scan.sh) reads zeros. `guest/argon2-opener.sh` proves argon2id at 512 MiB through the real opener on a throwaway volume.
`guest/name-scan.sh` maps every hit of the raw scan to a free block, the journal or a file (debugfs icheck / ncheck); `guest/plant-canary.sh` plants a known plaintext first, so that a conversion without the scrub is shown to leave hits (the scan must have teeth).

## Scaling and honest limits

- **TCG** runs the guest at a fraction of the NUC's speed: phase 1 of a small state (16,400 files, `STATE_KIB` of `conversion.env`) takes about 17 to 21 minutes, mostly the per-file manifest
  (`sha256sum`, `stat`, `getfattr` per file); a full phase 2 about 25 minutes. On the NUC (KVM, a SATA M.2 SSD and a state of hundreds of GB) time is dominated by the copy. The timings are
  recorded in the report, they are not predictions.
- **Sizes.** The disk is sparse 120 GiB so that the real target root of 64 GiB fits (item 107). The state is about 0.6 GB. "State larger than the target root" (item 106) is shown
  with a scaled copy of the tools (`scaled-tools.sh 16 DIR`: target root 16 GiB, nothing else changed) and `guest/layout-fit.sh`: 17 GiB of `fallocate`d state (counted as used by the guest's
  file system, never written by QEMU) makes the layout check say fit, 14 GiB outside the state paths makes it say it does not fit. A whole conversion of 17 GiB under TCG (several hours) was not run;
  the 64 GiB path is the default run.
- **Not provable here** (goes to the visit): a real NAS and its squash, Tailscale and DNS, ACME certificates through Caddy (the harness puts a self-signed pair where
  neo's helper writes the real one: `guest/fake-cert.sh`), the BIOS, a real USB SSD and the real SATA SSD (its TRIM and write speed), the keyboard of the host, KVM speed.
- The scripted live boot (`run.sh --direct-iso`) boots the ISO's kernel and initrd with `systemd.unit=rescue.target systemd.setenv=SYSTEMD_SULOGIN_FORCE=1`, because the live
  user has no usable login on the serial line; `run.sh --boot-iso` boots through the ISO's own bootloader for the screenshot check.
- `mkhot.sh` + the HOT CD copy the current scripts over the stick's for quick iterations; those runs are not proof. Proof runs use a stick from `build-all.sh`.

## Preboot encryption proofs: an NVMe disk, a boot without the SATA disk, headscale (plan 2026-12-21, M1)

The unlock environment (initramfs on an unencrypted `/boot`, one LUKS2 volume with the whole system) and the move to a new disk need three more things from the harness:

| Piece                    | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New system disk          | `disks.sh fresh nvme` makes a sparse `nvme.qcow2` (`NEO_QEMU_NVME_GIB`, default 240). `run.sh start NAME --nvme FILE` adds it as an NVMe SSD (serial `NEOMOVE000002`, `bootindex=2`; FILE must be under `$NEO_QEMU_CACHE`). `disks.sh save/load/drop` carry it.                                                                                                                                                                                                                                                                                                                                                              |
| Boot from it alone       | `run.sh start NAME --no-main --nvme FILE` starts without the SATA disk (`--disk` is not needed). `--vars FILE` uses a variable store of its own (made empty from the template when new): a new file after a run is an NVRAM reset, and the machine boots through the fallback path `EFI/BOOT/BOOTX64.EFI`. `--fwd HOST:GUEST` (repeatable) forwards a port of the guest's own address, e.g. the unlock environment's ssh `2224:2222`.                                                                                                                                                                                        |
| Tailscale control server | `headscale.sh up` runs headscale (embedded DERP, no outside DERP map or update check, private CA, https) and `client-up` a tailscale test client (kernel tun, `tag:neod-test`) from images pinned by digest, on the Docker network `neo-hs`. `authkey [--tag tag:neod-unlock]` prints only a pre-auth key. The ACL in `$QC/headscale/policy.json` lets only the owner's nodes and the test client reach `tag:neod-unlock` on 443 and 2222. A guest reaches it as `https://neo-headscale:18080` after `10.0.2.2 neo-headscale` in its `/etc/hosts` and the CA from `headscale.sh ca`. The owner's real tailnet is never used. |

Smoke (recorded 2026-12-21): `run.sh start a --sata --disk … --nvme …` and `lsblk` in the guest show `sda` (serial NEOSSD000001, TRAN sata) and `nvme0n1` (NEOMOVE000002, TRAN nvme, 240G); `--no-main --nvme … --vars <new file>` boots the encrypted target to the lock page.
`spike/` holds the throw-away guest scripts of the preboot spike (`install/preboot/SPIKE.md` has the measured results); nothing in it is run by a test.

### What the harness itself reaches outside

Test harness only (the product's own connections are in `docs/outside-connections.md`). A run reaches the outside for: the Debian cloud image (`cloud.debian.org`, `setup.sh`, checked against its SHA512SUMS); apt packages inside the guests (the Debian mirrors, the Docker apt repository in the hook test, and `pkgs.tailscale.com` for the tailscale package of the preboot spike guests); and the container images of `headscale.sh` (headscale and tailscale from Docker Hub, pulled by digest). The headscale server runs with no outside DERP map and no update check, and every Tailscale test node (the `client-up` container and the guest's host tailscaled) runs with `TS_NO_LOGS_NO_SUPPORT=true`, so nothing is uploaded to Tailscale's log service. A test node only ever joins the throw-away headscale on the Mac's loopback, never the owner's tailnet.
