# Preboot encryption: the measured facts (spike, plan T1)

Measured on 2026-12-21 in QEMU guests on an Apple-silicon Mac (TCG, no KVM), never on a real host. The results are measurements or command output of single runs (one boot, one cut per point, not repeated); numbers that are **computed** are marked "computed", and "Not measured / limits" at the end says what the runs do not prove.
Numbers that depend on speed (seconds, MB/s) are **TCG numbers**: they say "works, and about how long relative to each other", they are not predictions for the NUC.

**Setup.** Debian 13 amd64 (cloud image, then the stock kernel `6.12.122+deb13-amd64`), UEFI (edk2), q35. Packages: `cryptsetup 2:2.7.5-2`, `initramfs-tools 0.148.4`, `dropbear-initramfs 2025.89-1~deb13u2`,
`cryptsetup-initramfs 2:2.7.5-2`, `dnsmasq 2.91-1+deb13u2`, `grub-efi-amd64 2.12-9+deb13u4` + `grub-efi-amd64-signed` + `shim-signed 1.51`, `e2fsprogs 1.47.2`, busybox 1:1.37.0-6, systemd/udev 257.13,
NetworkManager (Debian 13), `tailscale`/`tailscaled 1.106.6` from Tailscale's own apt source (key pinned by the SHA-256 of `install/tailscale/`), neod's node: the **official `node-v26.15.0-linux-x64`** (the exact tarball the release builder
downloads and checks against `install/release/node-checksums.txt`; sha256 `8cca2e7a…c1d6`) at `/opt/neo/current/node/bin/node`. Control server: headscale `v0.29.8` + a tailscale test client `v1.106.6` in Docker on the Mac
(`install/tools/state-lock/qemu/headscale.sh`, images pinned by digest). QEMU 11.1.3. The "NUC" is the main SATA disk (`sda`, 120 GiB); the new system disk is an NVMe disk (`nvme0n1`, 240 GiB sparse).

**What was built.** The target machine of the fresh-layout path in miniature, on the NVMe disk: ESP 1 GiB (vfat) + `/boot` 2 GiB (ext4) + LUKS2 (rest minus 48 GiB, `aes-xts-plain64`, argon2id) with **one ext4 `neo-root` holding the whole
system** (rsync of the running guest), `fstab` root `/dev/mapper/neo-root`, **no crypttab**, NetworkManager as the only network manager. GRUB installed in a chroot. The initramfs is built by a **prototype** of the plan's hook and
boot scripts (`install/tools/state-lock/qemu/spike/proto/`: throw-away, not the product code): node + a ~100-line unlock program, tailscaled, dnsmasq, `cryptsetup`, TLS pair, CA bundle, dropbear (from `dropbear-initramfs`).
The guest boots from the NVMe disk **alone** (`run.sh --no-main --nvme … --vars <new file>`: no SATA disk, empty UEFI variable store). All scripts are in `install/tools/state-lock/qemu/spike/` (`mac-*.sh` run on the Mac,
`NN-*.sh` and `s6-*.sh` in the guests through `vmssh.sh --script`). The raw logs stay out of git (local only, `.superpowers/sdd/preboot/spike-logs/`, so a later reader cannot re-check them from the repository: the key lines are quoted in this file).

## Answers, one line each

| #       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **S1**  | **Image gate passes, RAM gate fails strictly, passes lean (one boot per build, on a virtio guest, 19 MiB margin: indicative, to be re-measured in T8).** Full image with `MODULES=most`: **117 MiB** (≤ 150 ✓), `MODULES=dep`: 93 MiB, lean (`dep`, no `tailscale` CLI): **77 MiB**. RAM used while locked (MemTotal − MemAvailable, after boot): **552–575 MiB** with `most` (gate 512 ✗), **493 MiB** lean ✓. Boot-to-page **25–33 s** under TCG. Node = 146 MiB raw, ≈ 40 MiB in the zstd image.                                                                                                                                                          |
| **S2**  | tailscaled runs in the initramfs in kernel-tun mode with **no iptables/nft binary and no netfilter module**: it logs `router config failed (… protocol not supported); continuing` and still installs its routes; the lock page and dropbear answer over the tailnet (headscale), ACL enforced. `tailscale set --netfilter-mode=off` in the node's prefs removes the warning. It needs `/dev/net/tun` (mknod), module `tun`, a CA bundle for https control, and `TS_NO_LOGS_NO_SUPPORT=true`. Separate tagged node **and** host-state copy both work; the host's own tailscaled after `switch_root` logs in with its untouched state (same sha256, same IP). |
| **S3**  | `dropbear-initramfs`: options in `/etc/dropbear/initramfs/dropbear.conf`, keys in `/etc/dropbear/initramfs/{authorized_keys,dropbear_*_host_key}`; `-p 2222 -s -j -k -I 600` works; a `command=` key gets only its command (no shell), forwarding refused, password refused; its init-bottom kills dropbear (verified: no process, no 2222 after boot) and **itself brings every interface down** (`IFDOWN="*"`).                                                                                                                                                                                                                                            |
| **S4**  | With root on `/dev/mapper/neo-root` and **no crypttab entry** `cryptsetup-initramfs` prints **no warning, no error, no prompt**: its `cryptroot` scripts are inert, but it **already copies `cryptsetup`, `dmsetup`, the libraries, `askpass` and the crypto modules into every image**. Keep the package; our hook need not copy `cryptsetup` (harmless if it does).                                                                                                                                                                                                                                                                                        |
| **S5**  | `IP=:::::enp0s2:dhcp` and the static form `IP=10.0.2.15::10.0.2.2:255.255.255.0::enp0s2:off:10.0.2.3` both work; **/run moves to the real root** (S9); after init-bottom NetworkManager activates `neo-lan` and gets a fresh lease (same address) 1–2 s after it starts; sshd answers 27–34 s after the unlock call (TCG). **`MODULES=dep` adds no NIC driver: no network at all** until the hook adds it.                                                                                                                                                                                                                                                   |
| **S6**  | Header at offset 0 (16 MiB), data shifted 16 MiB, the last 16 MiB parked at the end during the pass; the ext4 UUID shows through the mapping and `/dev/disk/by-uuid/<ext4 uuid>` → the mapping. Process kill (SIGKILL of qemu, see limits: not a storage power loss) during `--init-only` (before and after the header) and during `--resume-only` (40 %): **`cryptsetup open` recovered automatically, fs clean, data intact, the pass finished with `--resume-only`**. `--resume-only --key-file FILE` ✓, `--progress-json` ✓ (format below). **`luksAddKey` mid-pass is refused**; `luksHeaderBackup` works mid-pass. TCG: 20 GiB in 467 s (≈ 46 MB/s).   |
| **S7**  | `resize2fs` shrink of a 20 GiB ext4 by 1 GiB + 32 MiB with 1 GiB of data above the cut: **29 s** (TCG). Process kill (SIGKILL of qemu on an idle file system, see limits) at 12 s (relocating) and 24 s (after the superblock was updated): **both times `e2fsck -fn` clean as found, data intact** (4 files, sha256).                                                                                                                                                                                                                                                                                                                                       |
| **S8**  | Separate `/boot` works: `EFI/debian/grub.cfg` = `search.fs_uuid <boot partition UUID> root` + `set prefix=($root)'/grub'` + `configfile …`, **unchanged by a re-run of `grub-install`**; `linux /vmlinuz-… root=UUID=<ext4 UUID inside LUKS>`; `GRUB_DEFAULT=saved` + `grub-set-default 'gnulinux-advanced-<id>>gnulinux-<ver>-advanced-<id>'` picks the kernel (verified through `/proc/cmdline` after a real boot) and **survives `update-grub`**. The Debian cloud image's own drop-in breaks `root=` (empty `root=PARTUUID=`): our drop-in must set `GRUB_DISABLE_LINUX_PARTUUID=true`.                                                                  |
| **S9**  | A file written to `/run/neo-preboot/` in the initramfs exists after `switch_root` **with the same mode** (0600 stays 0600, the 0700 folder stays 0700). `/run` is `tmpfs rw,nosuid,nodev,noexec`.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **S10** | **Yes.** A node child spawned with `stdio[3]='pipe'` (a socketpair), bound :443 as root, then `process.setgid(65534); process.setuid(65534)` in the listen callback: the page kept serving as uid/gid 65534 and every unlock request reached the root opener over fd 3. busybox has no entry for uid 65534; numeric ids are fine.                                                                                                                                                                                                                                                                                                                            |

## Plan changes needed

1. **O3 gate / T6 (S1): the RAM gate (512 MiB) is exceeded strictly (552–575 MiB) by the default build.** A lean build meets it (493 MiB, one boot, virtio guest: indicative; the NUC's NIC, NVMe/SATA and display drivers and firmware are not in this guest and `MODULES=dep` will pull them in): `MODULES=dep` **plus** `manual_add_modules` for the NIC driver, dm_crypt, tun (point 2), and **no `tailscale` CLI** in the image (tailscaled alone is enough; the CLI is 33 MiB raw). Or the gate is read as 600 MiB. Decision for the orchestrator/owner. The image gate (≤ 150 MiB) passes either way. On top of the steady state, argon2id at unlock needs the keyslot's memory (512 MiB on a fast CPU; here cryptsetup had lowered it to 90–157 MiB because the TCG benchmark could not reach 2 s at 512 MiB): **peak ≈ 1 GiB (computed: 493 MiB + 512 MiB argon2 memory; not measured, the measured argon2 memory was 90–157 MiB), so the runbook should say the host needs ≥ 2 GiB RAM (computed, not measured).** T8 re-measures the lean image size and the RAM while locked with the real `mkinitramfs` and the NUC's NIC driver, and the move-day runbook measures it on the NUC; the gate is not treated as met before that.
2. **T6 hook, `MODULES=dep` (S5): the NIC driver is mandatory.** Measured without it: `Begin: Waiting up to 180 secs for enp0s2 to become available` and no network. The plan already says `manual_add_modules` for the NIC of `IFACE`; keep it, and add a test that the build fails when the driver cannot be found (`/sys/class/net/<if>/device/driver/module`).
3. **T6 allow-list / boot scripts (S1, S2, S5): additions.** (a) the **CA bundle** `/etc/ssl/certs/ca-certificates.crt` (≈ 220 KB): without it tailscaled cannot reach the real https control plane (the plan's allow-list has none); (b) `mknod /dev/net/tun c 10 200` (devtmpfs has no `/dev/net`) and `modprobe tun` before tailscaled; (c) `ip link set lo up` (lo is **down** in the initramfs; dnsmasq on 127.0.0.1 failed with "Cannot assign requested address"); (d) dnsmasq needs `user=root` (the initramfs has no user `nobody`: "unknown user or group: nobody"); (e) `copy_exec ip` is not needed (busybox's `ip` is there); (f) `cryptsetup`, `dmsetup`, their libraries and `askpass` already come from `cryptsetup-initramfs` (S4); (g) `/etc/hosts` does not exist in the initramfs (only needed for tests with a fake name); (h) tailscaled must run with `TS_NO_LOGS_NO_SUPPORT=true` (no log upload from the unlock environment; `docs/outside-connections.md` lists the Tailscale control connection (line "Tailscale") but not the unlock environment, and a log-upload connection would be a new one, so the T8/T28 docs should name the locked-mode node and say logging is off).
4. **O2 / T6 / T7 (S2), owner answer: the separate locked-mode node needs a step the plan does not have yet.** `neo-preboot prepare` must create the node: a **second tailscaled** with its own state file (`--state=/etc/neo/preboot/ts-unlock/tailscaled.state`, `--tun=userspace-networking`, own socket), `tailscale up --authkey <tagged key> --hostname <host>-unlock`, then **`tailscale set --netfilter-mode=off`**, then stop it; the hook copies only that state file. On the real tailnet the owner must supply a **tagged auth key** (or OAuth client) for `tag:neod-unlock` once, besides the ACL line. Tagged nodes' keys do not expire (headscale: `node.expiry: 0`; on tailscale.com this is the documented behaviour for tagged nodes, **not measured here**). Measured: the unlock node and the host node are two nodes; after `switch_root` the host's own tailscaled comes up with its own, unchanged state (sha256 identical across boots) and its own IP.
5. **O13 / harness (S2): headscale's embedded DERP relay needs TLS.** Over plain http the test client's `tailscale ping` to the guest timed out five times and the guest's `tailscale netcheck` said "Tailscale could not connect to the 'neo test DERP' relay server"; with https and the private CA the same ping answered "via DERP(neo-test) in 4ms" at once. The harness now uses a private CA and https (`headscale.sh`), so the product's unlock environment carries a CA bundle in the proof too (point 3a). The test client also needs `TS_USERSPACE=false` (the image defaults to userspace networking, where kernel TCP never enters the tailnet).
6. **T7 `pin` / O1 (S8): the GRUB drop-in must also set `GRUB_DISABLE_LINUX_PARTUUID=true`** (a device-mapper root has no PARTUUID) and must not leave `GRUB_DISABLE_LINUX_UUID=true` from another drop-in (`/etc/default/grub.d/10_cloud.cfg` on cloud images). Measured on the first `update-grub` in the chroot: `root=PARTUUID= ro …` (empty, unbootable). Drop-ins are read in file-name order, so `neo-preboot.cfg` wins over `10_cloud.cfg`. `check` should refuse a `grub.cfg` that has a `root=` without a value.
7. **O9 / T32 (S6): `luksAddKey` is refused while a pass is unfinished** (`Operation incompatible with device marked for LUKS2 reencryption`, rc 1). The plan's "T1 checks whether it works; if it does the recovery key is added right after `--init-only`" is therefore settled: **no, the recovery key is added when the pass ends** (the O9 default stands; after the pass `luksAddKey` works, rc 0). `luksHeaderBackup` does work mid-pass (16 MiB file) but captures an in-progress header: T19's header backup of an in-place host should be taken after the pass ends (and the unfinished state documented).
8. **T30–T32 (S6): `--init-only` takes the mapper name as a third argument and activates the mapping at once** (`/dev/mapper/neo-root is now active and ready for online encryption`), with the ext4 UUID visible through it, so the in-place step can mount it without a separate `open`. After a process kill at the tested points a plain `cryptsetup open` re-attached the unfinished volume (a hybrid mapping of linear + crypt segments) without a manual recovery step; `--resume-only` then finished it. `--pbkdf-memory 524288` is honoured only as a ceiling (see point 1); T31 should record the keyslot's real memory (`luksDump`) and the doc must not promise 512 MiB on every machine.
9. **T6 `init-bottom` (S3): dropbear-initramfs' own init-bottom already kills dropbear and flushes/downs every interface** (`IFDOWN="*"`) and removes `~root/.ssh/authorized_keys`; ours only has to stop tailscaled/dnsmasq (flushing again is harmless). Dropbear's own premount already calls `configure_networking`, so ours must `PREREQ="dropbear"` (or tolerate a second call, which is harmless: measured).
10. **Harness (T2): `disks.sh save/load` used the names `neo-host.qcow2`/`nas`/`usb` while `fresh` creates `nuc.qcow2`** (pre-existing mismatch, so `save`/`load` skipped the NUC overlay). Fixed after the review (M1 fix): save, load and drop carry `nuc nas usb nvme`, with a test that runs them.

None of S1, S2, S4 or S6 contradicts the plan in a way that stops it, **except the S1 RAM gate (point 1)**, which needs a decision between the lean build and a 600 MiB gate; O3's fallback (Go) is not needed for the image gate.

---

## S1: size, RAM, time

Packages' node: `ls -la /opt/neo/current/node/bin/node` → **152,966,624 B** (146 MiB), dynamic (libstdc++, libatomic, libm, libgcc_s, libc). `tailscaled` 44,576,415 B, `tailscale` 34,505,845 B, `dnsmasq` 496,824 B.
`mkinitramfs -d <conf dir> -o /var/tmp/s1-*.img` in the running guest (`spike/11-s1-sizes.sh`; `COMPRESS=zstd`):

```
CHECK INFO S1 base-most:    image 38 MiB (40015606 B), build 94 s      # plain host, hook dormant (no /etc/neo/preboot.conf)
CHECK INFO S1 base-dep:     image 13 MiB (14006427 B), build 53 s
CHECK INFO S1 full-most:    image 117 MiB (123670759 B), build 117 s   # + node, tailscaled, tailscale, dnsmasq, cryptsetup, CA bundle, TLS pair, prototype scripts
CHECK INFO S1 full-dep:     image 93 MiB (97695436 B), build 144 s
CHECK INFO S1 nonode-most:  image 77 MiB (81306823 B), build 107 s     # full-most without node: node costs ≈ 40 MiB compressed
CHECK INFO S1 uncompressed main cpio: 301 MiB; node 146 MiB; usr/lib/modules 31 MiB
43 MiB usr/sbin/tailscaled, 33 MiB usr/bin/tailscale, 1 MiB dnsmasq, 1 MiB cryptsetup, 31 MiB usr/lib/x86_64-linux-gnu
```

In the target (chroot, `update-initramfs -c`): `initrd.img-6.12.122+deb13-amd64` = **123,667,053 B**, `vmlinuz` 12,199,872 B. **`/boot` use for two kernels** (**computed**, 2 × the image size; only one kernel plus a renamed copy was ever present, to be re-measured in T8): full-most 2 × 135.9 MB ≈ **259 MiB**; lean (below) 2 × 93 MB ≈ **177 MiB**; the 2 GiB `/boot` is fine.
Lean build (`MODULES=dep`, no `tailscale` CLI, no own `cryptsetup` copy, NIC driver added by the hook): image **80,827,631 B (77 MiB)**, unpacked 239 MiB, rebuild 50 s.

**RAM while locked** (the unlock page answering, tailscaled, dnsmasq, dropbear running; 4 GiB guest; `mac-rss-sum.sh`, from `/proc/meminfo` read through dropbear):

```
t1 full-most        MemTotal-MemAvailable 569 MiB   RSS sum of 20 processes 249 MiB   initramfs files in RAM (Cached) 300 MiB
t2 full-most        552 MiB                          RSS 183 MiB (9 processes)         300 MiB
t3 full-most, host state copy   575 MiB             RSS 245 MiB                        300 MiB
t4 LEAN (dep, no CLI)           493 MiB             RSS 292 MiB (28 processes, 20 of them udev workers) 239 MiB
```

Per process (t2): tailscaled 52 MB RSS, the opener (root) 54 MB, the page child (uid 65534) 60 MB, dropbear 3 MB, udev workers 5–7 MB each. The unpacked initramfs (300 MiB) is most of the "used" figure; the processes are ≈ 190–250 MiB.
After the unlock, the real system had `MemAvailable 3,623,260 kB` of 4,007,176 kB (the initramfs memory is freed at `switch_root`).

**Time (TCG, 4 vCPU, 4 GiB):** qemu start → first HTTPS 200 from the lock page forwarded to the Mac: **33 s, 33 s, 27 s, 25 s, 28 s** (t1–t5; includes 3 s of GRUB timeout and the UEFI start; kernel up at ≈ 7 s; the page's own uptime at its first answer 14–19 s). tailscaled `Starting → Running` 3 s after it starts. `cryptsetup open` (argon2id, memory 157 MiB, cost 4): **4–5 s**. From the unlock call to sshd of the real system: **27–34 s**.

O3 gate: image ≤ 150 MiB ✓ (117 / 93 / 77 MiB). RAM ≤ 512 MiB: ✗ for `most` + both CLIs (552–575), ✓ for the lean build (493: one run on a virtio guest, indicative; T8 and the first NUC visit re-measure it).
Go fallback not needed.

## S2: tailscaled in the initramfs

Setup in the guest: the host joined headscale as `neo-host` (`spike/05-ts-join.sh`: `tailscale up --login-server=https://neo-headscale:18080 --authkey … --hostname neo-host --accept-dns=false`); the separate node was made by
`spike/12-ts-unlock-node.sh`: a second `tailscaled --state=/etc/neo/preboot/ts-unlock/tailscaled.state --socket=/run/ts-unlock.sock --tun=userspace-networking --port=0`, `tailscale up --authkey <key made with headscale.sh authkey --tag tag:neod-unlock>
--hostname=neo-host-unlock`, stopped again. State file 2,318 B, mode 0600. In the initramfs (prototype `init-premount`): `modprobe tun; mkdir -p /dev/net; mknod /dev/net/tun c 10 200; cp -p state → /run/neo-preboot/ts/;
TS_NO_LOGS_NO_SUPPORT=true tailscaled --state=/run/neo-preboot/ts/tailscaled.state --socket=/run/neo-preboot/ts/sock --tun=tailscale0 &`.

Result in the locked guest (`31-initramfs-probe.sh` over dropbear):

```
3: tailscale0: <POINTOPOINT,MULTICAST,NOARP,UP,LOWER_UP> mtu 1280 …  inet 100.64.0.3/32 scope global tailscale0
100.64.0.3  neo-host-unlock   tagged-devices  linux  -
100.64.0.2  neo-host          neo             linux  -
# Health check:  - create table: get table: get tables: socket: protocol not supported
tailscaled: wgengine: Reconfig: router config failed (create table: get table: get tables: socket: protocol not supported); continuing to DNS config so name resolution still works
ip rule:  5270: from all lookup 52      ip route show table 52: 100.64.0.1 dev tailscale0 / 100.64.0.2 dev tailscale0 / 100.100.100.100 dev tailscale0
ls /usr/sbin/iptables /usr/sbin/nft → No such file      modprobe nf_tables → "Module nf_tables not found" (MODULES=most has no netfilter modules)
```

- **Netfilter missing is not fatal.** tailscaled in kernel-tun mode brings up the interface, the addresses and the routing table 52 itself; only the firewall part fails. No `nft` binary and no module is needed. With **`tailscale set --netfilter-mode=off`** in the node's prefs (done on the unlock node's state before the image build, `spike/target-edit-ts.sh`) the line "router config failed" and the health warning **disappear** (count of the line in the boot log: 1 → 0). No flag or `TS_DEBUG_FIREWALL_MODE` was needed.
- **Reachability** from the headscale test client (`tag:neod-test`, kernel tun, `spike/mac-ts-check.sh 100.64.0.3`): `tailscale ping` via DERP ✓; `https://100.64.0.3:443/status` → `{"state":"locked"}` ✓; `:2222` → `SSH-2.0-dropbear_2025.89` ✓; `:22` and `:8080` → **6 s timeout** (the ACL drops them; a refused port would answer at once, as in the host-state run below). The owner variant's ACL works as written: `tag:neod-unlock` receives only 443 and 2222 (and could initiate nothing: the policy has no rule with it as source).
- **Host-state variant (the plan's original O2)**, `TS_STATE=/var/lib/tailscale/tailscaled.state`: the unlock environment came up as `100.64.0.2` (the host's own IP), reachable from the test client, 443/2222 answered. After `switch_root` the host's tailscaled started with its own state: `tailscale status` online, **same IP 100.64.0.2, sha256 of `/var/lib/tailscale/tailscaled.state` identical** (`d5e08406…d749e5e`) in every boot. Exposure as in the plan: whoever holds `/boot` holds that node key (the test shows the node then has the host's ACL rights: all ports answered/refused at once).
- In the real system after the unlock: both nodes exist side by side, the unlock node goes offline when its tailscaled is stopped by init-bottom (1 s).
- Needed inside the image: `tailscaled` (and optionally `tailscale`), `/dev/net/tun`, module `tun`, `ip` (busybox), `resolv.conf` (written by `configure_networking`), **the CA bundle** (control plane is https; here the headscale test CA was in the bundle), `/etc/hosts` only because the test used a fake server name.

## S3: dropbear-initramfs on Debian 13 (2025.89)

- Files read by the hook: `/etc/dropbear/initramfs/dropbear.conf` (becomes `/etc/dropbear/dropbear.conf` in the image), `/etc/dropbear/initramfs/authorized_keys`, host keys `/etc/dropbear/initramfs/dropbear_{rsa,ecdsa,ed25519}_host_key` (generated on install). In the image: `usr/sbin/dropbear` (symlink `/sbin/dropbear`), `scripts/init-premount/dropbear`, `scripts/init-bottom/dropbear`. Login user root, shell `/bin/sh` (busybox ash), home `/root-XXXXXXXXXX`.
- Premount: `/sbin/dropbear -Fs ${DROPBEAR_OPTIONS}` in the background after `configure_networking` (it calls it itself). Our `DROPBEAR_OPTIONS="-p 2222 -s -j -k -I 600"` was applied: `ps` in the initramfs: `/sbin/dropbear -Fs -p 2222 -s -j -k -I 600`.
- `command=` works (`spike/mac-boot-locked.sh`; key = harness key with `command="/bin/echo forced-command-ok:$SSH_ORIGINAL_COMMAND",no-port-forwarding,…,no-pty`): `ssh … status` → `forced-command-ok:status`; asking for `id; cat /etc/passwd` → `forced-command-ok:id; cat /etc/passwd` (no shell). A local forward (`-L 18999:127.0.0.1:443`) was set up by the client but a request through it failed (`curl` rc 35: the server closed it). Password login → `Permission denied (publickey)`. The host key of the unlock ssh is its own (`SHA256:aepgaAcv…`, ed25519 `[127.0.0.1]:2224`).
- Init-bottom (read and run): waits for dropbear (`DROPBEAR_SHUTDOWN_TIMEOUT=60`), `kill -TERM` of its process group, removes `~root/.ssh/authorized_keys`, **and `ip link set dev X down; ip address flush; ip route flush` for every interface** (`IFDOWN="*"`). Verified in the real system after the unlock (`32-after-boot.sh`): `no dropbear process`, listening sockets only `22` (and the local resolver); the page's 443 and the 2222 are gone.

## S4: cryptsetup-initramfs on a root without a crypttab entry

`update-initramfs -c -k 6.12.122+deb13-amd64` in the chroot (fstab root `/dev/mapper/neo-root`, no `/etc/crypttab`), whole output:

```
update-initramfs: Generating /boot/initrd.img-6.12.122+deb13-amd64
```

No warning, no error. `lsinitramfs` of an image built with our hook set to **not** copy `cryptsetup` (`WITH_CRYPTSETUP=0`, lean build) still contains:
`usr/sbin/cryptsetup`, `usr/sbin/dmsetup`, `usr/lib/x86_64-linux-gnu/libcryptsetup.so.12*`, `libdevmapper.so.1.02.1`, `libjson-c.so.5*`, `libcrypto.so.3`, `usr/lib/cryptsetup/{askpass,functions}`, `usr/bin/cryptroot-unlock`,
`scripts/local-top/cryptroot`, `scripts/local-block/cryptroot`, `scripts/local-bottom/cryptroot` (+ `cryptopensc`, `cryptgnupg-sc`), and the modules `dm-crypt`, `dm-mod`, `aesni-intel`, `cryptd`, `crypto_simd`, `gf128mul`, `af_alg`, `algif_skcipher`, `crc32c_*`.
At boot there is **no `/cryptroot`, no `/conf/conf.d/cryptroot`**, so the `cryptroot` scripts do nothing and never prompt; the unlock program opened the volume (`cryptsetup open --type luks2 --allow-discards --key-file=- <by-partuuid> neo-root`, secret on stdin, exit 2 = wrong) without interference.
In the real system: no `/etc/crypttab`, `dmsetup ls` → `neo-root (254:0)`, `cryptsetup status neo-root`: LUKS2, `aes-xts-plain64`, 512-bit key, `flags: discards`.
**Decision: keep the package, no `CRYPTSETUP=n`, no purge.** Files our hook must add itself: the NIC driver (point 2) and `tun`; `dm_crypt` is added by `cryptsetup-initramfs`/`MODULES=most` but the hook should still `manual_add_modules dm_crypt` (it was present in the lean `dep` image too). `libargon2` is not a separate file: argon2 is built into `libcryptsetup` (`/lib/…/libcryptsetup.so.12`, no `libargon2.so` was needed or copied).

## S5: network hand-over

Before init-bottom (in the initramfs, `/run/net-enp0s2.conf` from klibc ipconfig): `PROTO='dhcp'`, `IPV4ADDR='10.0.2.15'`, `IPV4NETMASK='255.255.255.0'`, `IPV4GATEWAY='10.0.2.2'`, `IPV4DNS0='10.0.2.3'`, `DHCPLEASETIME='86400'`; `/etc/resolv.conf` = `nameserver 10.0.2.3` (written by `configure_networking`); **no `/etc/hosts`**.
Static form (`initramfs.conf`: `IP=10.0.2.15::10.0.2.2:255.255.255.0::enp0s2:off:10.0.2.3`): `PROTO='none'`, same address/gateway/DNS in the file, resolv.conf the same; the 8th field is the DNS server.
After the unlock (`32-after-boot.sh`, NetworkManager profile `neo-lan` with `method=auto`, built into the target; `systemd-networkd` masked and netplan removed — **the cloud image's netplan/networkd config had made NM report the NIC "unmanaged"**, so that was fixed in the target first):

```
enp0s2   UP   10.0.2.15/24 …        default via 10.0.2.2 dev enp0s2 proto dhcp src 10.0.2.15 metric 100
GENERAL.STATE:100 (connected)   GENERAL.CONNECTION:neo-lan   IP4.ADDRESS[1]:10.0.2.15/24   IP4.GATEWAY:10.0.2.2
NetworkManager: device (enp0s2): state change: unavailable -> disconnected … Activation: starting connection 'neo-lan' … dhcp4 (enp0s2): state changed new lease, address=10.0.2.15, acd pending … activated
[   80.296] systemd[1]: Started NetworkManager.service     [   80.609] NM dhcp4 new lease     [   81.028] enp0s2 activated     [   81.269] Started ssh.service
```

So: init-bottom's `ip addr flush` + `ip link set down` (ours and dropbear's) → NM brings the link up again and takes a new lease within ≈ 1 s of its start, with no manual step and no stale address. `/run` is moved (S9). Measured twice with DHCP and once with the static initramfs line (NM then used DHCP as configured).
`MODULES=dep` (first lean build, **without** the NIC driver in the hook): the initramfs stalls at `Begin: Waiting up to 180 secs for enp0s2 to become available` and the page never appears (`spike-logs/boot-t4-nodriver*`); with `manual_add_modules virtio_net` (from `/sys/class/net/enp0s2/device/driver/module`) it works. `lo` is down in the initramfs until `ip link set lo up`.

## S6: `cryptsetup reencrypt` on a 20 GiB ext4

Scratch disk with one GPT partition of exactly 20 GiB (`/dev/sda1`, 21,474,836,480 B), ext4 label `neodata`, 3.0 GiB of planted files (501 files incl. a symlink and a sparse file), `sha256sum` manifest on the other disk.
`e2fsck -fy`, `resize2fs /dev/sda1 5234688` (= 5,242,880 blocks − 8,192 blocks = 32 MiB; 2 s), then:

```
cryptsetup reencrypt --encrypt --type luks2 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000 --init-only --reduce-device-size 32m --key-file=- /dev/sda1 neo-root </run/s6.key
/dev/mapper/neo-root is now active and ready for online encryption.        # rc 0, 21 s (argon2 benchmark under TCG + header)
```

`cryptsetup luksDump` right after:

```
Version: 2   Epoch: 4   Metadata area: 16384 [bytes]   Keyslots area: 16744448 [bytes]   Requirements: online-reencrypt-v2
Data segments:  0: linear offset 21458059264 length 16 MiB           (the last 16 MiB of the old data, parked at the end)
                1: linear offset 16777216 length 21424504832
                2: linear offset 21458059264 length 16 MiB  flags: backup-moved-segment
                3: linear offset 0 length 21441282048      flags: backup-previous
                4: crypt  offset 16777216 length (whole device)   cipher aes-xts-plain64  sector 512  flags: backup-final
Keyslots: 0: luks2 (unbound) Key 512 bits  PBKDF argon2id  Time cost 4  Memory 90959  Threads 3 …     1: reencrypt (unbound)
```

- **Header placement:** the LUKS2 header (16 MiB: 16 KiB metadata + 16,744,448 B keyslot area) is at **offset 0**; the encrypted data starts at **16 MiB** (the file system is shifted right by 16 MiB; the other 16 MiB of the 32 MiB reduction hold the parked last data block while the pass runs).
- **UUIDs:** `blkid /dev/mapper/neo-root` → `LABEL="neodata" UUID="8b53124a-…" TYPE="ext4"` (the original ext4 UUID, unchanged); `/dev/disk/by-uuid/8b53124a-… → ../../dm-0`; the LUKS UUID `764276d8-…` points at `sda1`. `dmsetup table neo-root` during the pass: `0 32768 linear 8:1 41910272` + `32768 41844736 linear 8:1 32768` (then, mid-pass, a `crypt aes-xts-plain64 …` segment is added; after the pass one `crypt` segment). The fs mounted through it and was readable.
- **Throughput (TCG, 3 vCPU):** online pass `cryptsetup reencrypt --resume-only --key-file=/run/s6.key --progress-json --progress-frequency=5 /dev/sda1` (the device was open and the fs mounted; "Auto-detected active dm device 'neo-root'"): 28.8 MB/s at the start, **467 s for 20 GiB (≈ 46 MB/s average)**; on the 4 GiB tests 55–80 MB/s.
- **`--progress-json` format** (one line per interval, all values strings): `{"device":"/dev/sda1","device_bytes":"754974720","device_size":"21441282048","speed":"28643911","eta_ms":"722188","time_ms":"26357"}` (`speed` in B/s).
- **`--resume-only --key-file FILE`** works (offline and online); `--key-file=-` works for `--init-only`.
- **During the pass:** `luksAddKey` → `Operation incompatible with device marked for LUKS2 reencryption. Aborting.` rc 1; `luksHeaderBackup … --header-backup-file` → rc 0, 16,777,216 B; `luksOpen --test-passphrase` with a key that was not added → rc 2 (no key). **After the pass** `luksAddKey --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000` → rc 0 (the new keyslot got Memory 93,958 KiB, cost 4, because of the TCG benchmark; the ceiling is not a promise).
- **After the pass:** single `crypt` segment at offset 16 MiB, no `Requirements` line, `e2fsck -fn /dev/mapper/neo-root` clean (`515/1310720 files`), `sha256sum -c` of all 501 files **OK**.

"Power cuts" (`run.sh kill` = SIGKILL of the qemu process, which is **not** a storage power loss: see limits; 4 GiB partition with 1 GiB data, the ext4 shrunk by 32 MiB first; from a checkpoint each time; `spike/mac-s6-cut.sh`, `s6-after.sh`):

| cut                                                                                               | state on disk after the reboot                                                                           | `cryptsetup open --key-file`                                                                          | fs                                                                                                                                                                                     | data         | finish                                   |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------- |
| `--init-only`, 4 s in (argon2 benchmark, before any header)                                       | **no LUKS header**, partition = the shrunk ext4                                                          | `Device /dev/sda1 is not a valid LUKS device`, rc 1                                                   | `e2fsck -fn` clean                                                                                                                                                                     | 301 files OK | start again                              |
| `--init-only`, 12 s in (header written, `online-reencrypt-v2` requirement, segments 0–4 as above) | LUKS2 header, nothing re-encrypted yet                                                                   | rc 0, hybrid mapping (`linear` only)                                                                  | clean                                                                                                                                                                                  | 301 OK       | `--resume-only` finished in 56 s, all OK |
| `--init-only`, 18 s in                                                                            | same                                                                                                     | rc 0                                                                                                  | clean                                                                                                                                                                                  | 301 OK       | `--resume-only` 81 s, all OK             |
| `--resume-only`, **≈ 40 % through** (1.69 of 4.26 GB, fs mounted rw)                              | segments `linear` (parked 16 MiB) + `linear` (not yet done) + `crypt` (done part), requirement still set | **rc 0 automatically**; table `0 32768 linear …`, `32768 4915200 linear …`, `4947968 3375104 crypt …` | `e2fsck -fn` complains only `Feature orphan_present is set but orphan file is clean` (the fs was mounted rw when the VM died; same message after a clean pass that was cut afterwards) | 301 OK       | `--resume-only` 37 s, all OK             |
| `--resume-only`, 60 s (the pass had just finished)                                                | one `crypt` segment                                                                                      | rc 0                                                                                                  | same orphan note                                                                                                                                                                       | 301 OK       | nothing to do                            |

So: **after a process kill at these five points there was no manual recovery step**. `cryptsetup open` recovered the unfinished volume on its own (it opens the hybrid mapping); the file system was consistent and the data intact after each of these cuts; `--resume-only` then completes the pass. Windows not covered: a cut inside the few milliseconds of the header write itself (the 4 s cut was before it, 12 s after), a cut while the system writes, a cut that loses the write cache (M7 matrix, plan T33/T34).
`--pbkdf-memory 524288` came out as **Memory 90,959 KiB** (reencrypt keyslot) / **156,972 KiB** (luksFormat of the target) on this slow machine: the benchmark lowers the memory to meet `--iter-time 2000` (cost 4 is the minimum); the option is a ceiling.

## S7: resize2fs

20 GiB partition, ext4, 19 files of 1 GiB (`fallocate`), the last four filled with random data, the first 15 deleted: 4.5 GiB used, `f18` ends at block 5,099,519 and `f19` runs from 5,099,520 to the end of the file system (5,242,879), so **about 1 GiB of data lies above the cut** (target 4,972,544 blocks = 5,242,880 − 270,336 = 1 GiB + 32 MiB).

```
e2fsck -fy → clean       resize2fs -p /dev/sda1 4972544:  Begin pass 2 (max = 270336) Relocating blocks … Scanning inode table …
The filesystem on /dev/sda1 is now 4972544 (4k) blocks long.     CHECK INFO S7 resize2fs to 4972544 blocks took 29 s
e2fsck -fn: 16/1245184 files, 1171302/4972544 blocks     f16: OK  f17: OK  f18: OK  f19: OK     (sha256, random data)
```

Power cut: **12 s into the resize** (in "Relocating blocks"): after the reboot `e2fsck -fn` on the old, unshrunk fs: clean, "as found" (5,242,880 blocks), nothing to repair, `sha256sum -c`: all four OK, the fs block count still 5,242,880 (the shrink had not been committed).
**24 s in** (after relocation, superblock already shrunk): `e2fsck -fn` clean as found (`1171302/4972544 blocks`, the new size), `e2fsck -fy` has nothing to do, all four files OK, block count 4,972,544. So resize2fs left no inconsistent state after a process kill at either point (idle file system, nothing else writing). That says nothing yet about a real power loss (lost write cache, reordering) or about writes during the resize; both go to the M7 matrix. Not every window can be shown; the backup demand of T29 stands.

## S8: GRUB with a separate `/boot`

Partitions: `p1` ESP vfat 1 GiB, `p2` `/boot` ext4 2 GiB (UUID `010c7b33-…`), `p3` LUKS. Inside the chroot: `grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian` and `… --removable`, then `update-grub`.

```
/boot/efi/EFI/BOOT/{BOOTX64.EFI,grubx64.efi,mmx64.efi,BOOTX64.CSV,grub.cfg}   /boot/efi/EFI/debian/{shimx64.efi,grubx64.efi,mmx64.efi,fbx64.efi,BOOTX64.CSV,grub.cfg}
EFI/debian/grub.cfg:      search.fs_uuid 010c7b33-5d10-4521-802a-a7078a08a81d root
                          set prefix=($root)'/grub'
                          configfile $prefix/grub.cfg
(identical after a second `grub-install --bootloader-id=debian`, which is what a grub-efi-amd64-signed upgrade runs)
```

`grub.cfg` (after removing the cloud image's drop-in, see below): `search --no-floppy --fs-uuid --set=root 010c7b33-…` then `linux /vmlinuz-6.12.122+deb13-amd64 root=UUID=6f365f67-492f-4372-8fd6-56f21eb942a6 ro console=tty0 console=ttyS0,115200 …`
(paths relative to the `/boot` partition; **6f365f67… is the ext4 UUID inside LUKS**), `initrd /initrd.img-…`. GRUB never needed `cryptomount` because `/boot` is outside the volume.
**Cloud-image quirk (measured, first `update-grub`):** `/etc/default/grub.d/10_cloud.cfg` (`GRUB_DISABLE_LINUX_UUID=true`, `GRUB_DISABLE_LINUX_PARTUUID=`) gave `linux … root=PARTUUID= ro …` (empty) in all three entries, because a device-mapper root has no PARTUUID. With a drop-in `GRUB_DEFAULT=saved`, `GRUB_DISABLE_LINUX_PARTUUID=true` (and the cloud drop-in removed) all entries got `root=UUID=6f365f67-…`.
Saved default (`/etc/default/grub.d/neo-preboot.cfg`: `GRUB_DEFAULT=saved`), with a second entry (a renamed copy of the same kernel/initrd as `6.12.99-spike-amd64`):

```
menuentry 'Debian GNU/Linux' … 'gnulinux-simple-6f365f67-…'
submenu 'Advanced options for Debian GNU/Linux' … 'gnulinux-advanced-6f365f67-…'
    menuentry '… with Linux 6.12.122+deb13-amd64' … 'gnulinux-6.12.122+deb13-amd64-advanced-6f365f67-…'
    menuentry '… with Linux 6.12.99-spike-amd64'  … 'gnulinux-6.12.99-spike-amd64-advanced-6f365f67-…'
grub-set-default 'gnulinux-advanced-6f365f67-…>gnulinux-6.12.99-spike-amd64-advanced-6f365f67-…'   rc 0
grub-editenv list → saved_entry=gnulinux-advanced-…>gnulinux-6.12.99-spike-amd64-advanced-…        (the same after another update-grub)
```

and the next real boot: `cat /proc/cmdline` → `BOOT_IMAGE=/vmlinuz-6.12.99-spike-amd64 root=UUID=6f365f67-… ro …` (t1 boot). The newest kernel (6.12.122) was **not** chosen: the pin holds. Also proven: with a **fresh UEFI variable store** (no boot entries) OVMF boots through `EFI/BOOT/BOOTX64.EFI` into the same chain (every locked boot after the first used `run.sh --no-main --nvme … --vars <new file>`).

## S9: `/run/neo-preboot` after `switch_root`

Written in local-top by the unlock program, read after the unlock in the real system:

```
drwx------ 2 root root 140 /run/neo-preboot
-rw-r--r-- attempts   -rw------- opened   -rw-r--r-- pids   -rw-r--r-- spike.log   -rw-r--r-- tailscaled.log
644 root /run/neo-preboot/attempts   600 root /run/neo-preboot/opened
/run tmpfs rw,nosuid,nodev,noexec,relatime,size=400720k,mode=755
attempts: {"at":"2026-12-21T17:09:10.187Z","source":"10.0.2.2","result":"wrong"} {"at":"…17:09:12.574Z","source":"10.0.2.2","result":"opened"}
```

Files, modes and owner survive; the initramfs' `/run` is moved, not copied. (The prototype's `attempts` is world-readable because the node `appendFileSync` default mode is 0644: the product writes it 0600/0640 as T4 says.)

## S10: node privilege drop

`unlock-spike.js` (node built-ins only): parent (root) spawns itself with `ROLE=page` and `stdio: ['ignore','inherit','inherit','pipe']` (fd 3 = a socketpair); the child `https.createServer(…).listen(443, '0.0.0.0', () => { process.setgid(65534); process.setuid(65534); })`. Console line: `page: listening on 443 as 0; now uid=65534 gid=65534 rss=…`.
`GET /stats` from the Mac through the forward: `{"uid":65534,"gid":65534,"rss":60538880,…,"node":"v26.15.0"}`; `ps` in the initramfs: opener `uid=0`, page `uid=65534`; `POST /unlock` with a wrong password → 401 `{"result":"wrong"}`, with the right one → 200 `{"result":"opened"}`, both through fd 3 to the root opener, which ran `cryptsetup open` with the secret on stdin and wrote `attempts`/`opened`. (The child read the TLS key before the drop; that it can read nothing else was not tested.)

## Harness (T2) smoke

`run.sh start a --sata --disk vm-a.qcow2 --nvme vm-a-nvme.qcow2` → `lsblk -o NAME,SIZE,TYPE,TRAN,SERIAL,MODEL` in the guest: `sda 120G disk sata NEOSSD000001 QEMU HARDDISK` and `nvme0n1 240G disk nvme NEOMOVE000002 QEMU NVMe Ctrl`; `ls /sys/firmware/efi` ✓.
`run.sh start a --no-main --nvme vm-a-nvme.qcow2 --vars <new file> --fwd 2224:2222` boots the encrypted target to the lock page (above). `headscale.sh up` / `client-up` / `authkey --tag tag:neod-unlock|tag:neod-test` used throughout.

## Not measured / limits

- Real hardware: the NUC's NIC driver, NVMe/SATA timings, firmware behaviour (Secure Boot state, BootNext), real NetworkManager profiles (static, wifi), a real tailnet (control plane https with public CAs, key expiry, ACL syntax on tailscale.com; headscale's ACL was used), a real DNS setup for dnsmasq.
- **The "power cuts" are SIGKILLs of the qemu process** (`run.sh kill`) on an idle file system. Everything the guest had already handed to the host survives a SIGKILL, so lost write-cache contents and write reordering (what a real power loss does to `resize2fs` and `cryptsetup reencrypt`) are **not** exercised, and nothing else wrote during the pass or the resize (the in-place pass in the plan runs on a live system). Only one mid-pass point (≈ 40 %) and one at the end were cut for `--resume-only`, two for `resize2fs`; the `--init-only` header-write window is not covered. The M7 matrix (plan T33/T34) adds cuts with concurrent writes and a cache-dropping cut (qemu `cache=none`/`blkdebug`, or a kill during an fsync-heavy load). The conclusions above are "recovered after a process kill at these points", not "every power cut is safe".
- **Computed, not measured:** the ≈ 1 GiB argon2 peak, the ≥ 2 GiB RAM minimum and the `/boot` size for two kernels. **One run only:** the 493 MiB RAM figure (virtio guest, 19 MiB under the gate). Re-measured in T8 (real `mkinitramfs`, the NUC's NIC driver) and on the NUC at move day.
- TCG speeds only; the MB/s and seconds above are not NUC numbers. The in-initramfs argon2 memory was 157 MiB here; the NUC will use up to 512 MiB.
- dnsmasq was proven to start (`user=root`) but not queried; the full allow-list/`check` logic, `tpm`/Secure-Boot signing and multi-kernel image checks belong to T6–T8.
- Only two kernels' worth of GRUB entries (one real, one renamed copy) were tried.
