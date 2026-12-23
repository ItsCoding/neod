# MUST-PROVE: the system move in QEMU (plan M5, tasks T25 to T27)

One line per item: `ITEM STATUS date commit evidence: what was shown`. STATUS is PASS, FAIL or NOT RUN. A FAIL names the finding; a NOT RUN names the reason.
Every run is a QEMU guest (amd64) on a GitHub x64 runner with KVM (workflow `.github/workflows/preboot-proof.yml`, the accelerator is printed in every log line "starting ... (KVM, ...)")
or, for the first drivers' runs, on an Apple-silicon Mac under TCG (emulation, much slower). Times and speeds are **virtual-machine numbers**, never a prediction for the NUC.
Evidence is a CI run (`run <id>, job <group>, log <scenario>.out`) or a log file name in the report folder `.superpowers/sdd/preboot/m5/logs/` (not committed; the key lines are quoted in `M5-report.md`).

What QEMU cannot prove: the NUC's firmware (its boot menu key, NVRAM quirks, whether it keeps two `debian` entries, how it treats BootNext), the real NIC driver
in the lean image, the real Tailscale control plane and its ACL syntax (headscale is used), real storage speeds, a real power loss (a SIGKILL of the QEMU
process loses nothing that the guest handed to the host; the cache-dropping cut is a separate item), the NAS and its squash, Secure Boot with the owner's keys.

## Plain and encrypted move (plan T26 P1 to P14, T27 E1 to E15)

| Item | Status | Date | Commit | Evidence | What |
| --- | --- | --- | --- | --- | --- |
| P1 | PASS | 2026-12-22 | b389b225 | CI run 51128723637 (commit e1f0e539, KVM), job plain-happy, logs/p1.out | plain happy path: check, prepare, copy, cutover, reboot, trial, finish; `/boot` on p2, the ESP stub searches p2 :: plain happy path end to end incl. finish; 26 PASS 0 FAIL, 2278 s; /boot on p2, ESP stub searches p2 by UUID, kernel command line names the root by UUID |
| P2 | NOT RUN | | | | power cut during prepare (sfdisk, mkfs): old boots, prepare refuses, `--redo` works |
| P3 | NOT RUN | | | | power cut during copy pass 1 and 1b |
| P4 | NOT RUN | | | | power cut during cutover at steps 2 to 5 |
| P5 | NOT RUN | | | | power cut after the hold-back, before BootNext |
| P6 | NOT RUN | | | | power cut during the trial boot |
| P7 | NOT RUN | | | | power cut during finish |
| P8 | NOT RUN | | | | both disks after finish boot the new one, the old one is not mounted |
| P9 | PASS | 2026-12-22 | 1b78be95 | CI run 51146072463 (3e0799be, KVM), job plain-misc, logs/p9.out | only the new disk attached :: only the new disk attached: the new disk boots alone (root /dev/nvme0n1p3) |
| P10 | PASS | 2026-12-22 | 1b78be95 | CI run 51146072463 (3e0799be, KVM), job plain-misc, logs/p10.out | only the old disk attached after finish :: only the old disk attached after finish: it boots, the hold-back marker is there, neo and docker do not start, ssh works |
| P11 | NOT RUN | | | | way back after changes on the new disk |
| P12 | PASS | 2026-12-22 | 1c7f152a | CI run 51017677384 (commit 9f57e577, KVM), job plain-misc, logs/p12.out | full old disk: check refuses, nothing written :: check refuses a full old root (free 1 GiB first), nothing written to the new disk |
| P13 | PASS | 2026-12-22 | 1b78be95 | CI run 51146072463 (3e0799be, KVM), job plain-misc, logs/p13.out | NVRAM reset after finish :: fresh NVRAM and only the new disk: the removable fallback EFI/BOOT/BOOTX64.EFI boots the new system; with fresh NVRAM and both disks the firmware's device order decides (old disk first in the harness): the product cannot decide it |
| P14 | PASS | 2026-12-22 | b389b225 | CI run 51128723637, job plain-happy, logs/p1.out | downtime estimate against the measured cut-over (emulated) :: cut-over wall time 908 s against the estimate 'about 20 minutes (15 to 25 minutes)' printed by copy (emulated, KVM on a hosted runner; the NUC's disks and CPU differ) |
| E1 | PASS | 2026-12-22 | b389b225 | CI run 51151642423 (manual, groups e1, KVM), artifact preboot-proof-adhoc, logs/e1.out | encrypted happy path, unlock through the page, finish :: encrypted happy path end to end on a Debian 13 guest: check, prepare, copy, cut-over (chroot image build, pin, check, leak check), reboot, lock page after 12 s, unlock through the page (curl sees opened), real system on the opened volume on the new disk, verify.sh 188 lines no FAIL, finish, one debian entry first, old disk bit-for-bit unchanged after the cut-over (35 PASS 0 FAIL, 1722 s) |
| E2 | PASS | 2026-12-22 | 901e95c1 | CI run 51146072463 (3e0799be, KVM), job enc-happy, logs/e2.out | unlock by ssh -p 2222 :: unlock by ssh -p 2222 as root: opened with source ssh:10.0.2.2, the real system on the opened volume, verify.sh 188 lines no FAIL (16 PASS) |
| E3 | PASS | 2026-12-22 | 901e95c1 | CI run 51146072463 (3e0799be, KVM), job enc-happy, logs/e3.out | unlock at the serial console :: unlock at the serial console: opened with source console |
| E4 | PASS | 2026-12-22 | 1b72b9f1 | CI run 51146072463 (commit 3e0799be, KVM), job enc-ts, logs/e4.out | unlock environment over Tailscale (headscale), host node after boot :: unlock environment over Tailscale with headscale: the locked host is a tagged node (tag:neod-unlock, 100.64.0.3), the lock page answers over the tailnet (state locked), dropbear answers on 2222 over the tailnet, the unlock by the page opens (curl {"result":"opened"}), the host's own tailscaled comes back with the same tailnet IP (100.64.0.2); headscale is not the real control plane |
| E5 | NOT RUN | | | | recovery key with dashes at the page |
| E6 | NOT RUN | | | | rate limits: 6 wrong from one address, 21 across page and ssh, the unlock log and Home |
| E7 | FAIL | 2026-12-22 | 97e3c8d8 | CI run 51146072463 (3e0799be, KVM), job gates, logs/e7.out | canary: raw scan of p1, p2, the reserve and every unpacked initramfs :: raw scans are clean: 0 hits of the canary on the ESP, /boot, the 48 GiB reserve, the ciphertext partition and the unpacked initramfs, and the control finds a token planted in zeros; BUT the canary of the stack volume (secretstack_data) was not found on the new system (cause open: diagnostics added, rerun pending) |
| E8 | NOT RUN | | | | kernel update: new image checked, pinned, next boot unlocks |
| E9 | NOT RUN | | | | broken input: the hook fails, old image kept, pin stays, next boot unlocks |
| E10 | PASS | 2026-12-22 | 97e3c8d8 | CI run 51146072463 (3e0799be, KVM), job enc-power, logs/e10.out | power cut while locked during the trial boot :: after a power cut during the trial boot the next boot is the old disk and status says boot-new; boot-new sets the new disk again; the new disk shows the lock page and unlocks (23 PASS) |
| E11 | PASS | 2026-12-22 | b7a32d3c | CI run 51146072463 (3e0799be, KVM), job enc-power, logs/e11.out | power cut during the encrypted cutover before the records :: power cut (QEMU process killed) 3 s after step 2, 20 s after step 3, 20 s after step 4 and 60 s after step 5 of the encrypted cut-over: each time the old disk boots normally (no hold-back marker, neod, Docker, stacks, VM up) and cutover again completes (36 PASS); steps 6 and 7 were not cut in this run |
| E12 | NOT RUN | | | | header backup, damaged header, restore from the unlock environment |
| E13 | NOT RUN | | | | way back from the encrypted new disk |
| E14 | NOT RUN | | | | house DNS while locked |
| E15 | PASS | 2026-12-22 | b389b225 | CI run 51151642423 (E1) | image size and boot-to-page time (emulated) :: lean image (MODULES=dep) 53.8 MiB; first boot of the new disk to the lock page 5 to 12 s; unlock call to ssh of the real system 13 s (KVM, emulated hardware) |

## Gates from the reviews (M2, M3)

| Item | Status | Date | Commit | Evidence | What |
| --- | --- | --- | --- | --- | --- |
| G1 | NOT RUN | | | | lean image (`MODULES=dep`) builds inside the chroot of the new root, boots; size and RAM while locked measured (target 512 MiB) |
| G2 | PASS | 2026-12-22 | b389b225 | CI run 51151642423 (E1), 51128723637 (P1) | the kernel hooks exist after the move; BootNext boots the new disk; plain mode finds its root by UUID :: kernel hooks zzz-neo-preboot-pin in postinst.d and postrm.d exist and are executable on the new disk, post-update check hook exists; BootNext boots the new disk (root on the new serial after the reboot); plain mode: kernel command line names the root by UUID |
| G3 | NOT RUN | | | | package install in the chroot offline from the packages fetched before, and with a dangling resolv.conf |
| G4 | PASS | 2026-12-22 | b389b225 | CI run 51128723637 (P1), logs/p1.out | the cut-over verify on a real mount tree (/proc, /sys, NFS) :: the cut-over verify (manifest of the stopped system against the new disk, 101930 files) ran on a real mount tree with /proc, /sys, /dev and the NFS share mounted below /; it matched |
| G5 | NOT RUN | | | | the leak check against a really discarded reserve |
| G6 | PASS | 2026-12-22 | 97e3c8d8 | CI run 51146072463 (3e0799be, KVM), job gates, logs/g6.out | a separate /var/lib/docker partition is refused :: check and prepare refuse a separate /var/lib/docker partition, name it, and write nothing to the new disk :: check and prepare refuse a separate /var/lib/docker partition and name it; nothing written to the new disk (second confirmation) |
| G7 | PASS | 2026-12-22 | b389b225 | CI run 51151642423 (E1), logs/e1.out | the page shows "opened" after the unlock (curl and a browser) :: curl sees {"result":"opened"} with HTTP 200 after the unlock; headless Chrome screenshot of the lock page is in the artifact; a browser typing the password is not automated |
| G8 | PASS | 2026-12-22 | 1b78be95 | CI run 51146072463 (commit 3e0799be, KVM), job enc-header, logs/g8.out | an open ssh menu session does not delay the boot :: an open ssh session held at the unlock menu did not delay the boot: unlock to ssh of the real system 13 s with the session, 14 s without (KVM) |
| G9 | NOT RUN | 2026-12-23 | 4159d8a4 | withdrawn: run 51146072463 logs/g9.out | SIGKILL of a real cut-over followed by a rerun :: SIGKILL of the whole process group of a real cut-over (during the final copy of the encrypted move), then cutover again: the stale binds and the opened volume were cleared and the second cut-over finished :: the earlier PASS is withdrawn: the harness passed its item as the first argument, kill-move.sh took it as the process pattern and killed its own ssh session, not the cut-over (found 2026-12-23; fixed in the harness, rerun pending) |
| G10 | PASS | 2026-12-22 | 97e3c8d8 | CI run 51146072463 (3e0799be, KVM), job gates, logs/g10.out | the recovery key after a reboot between prepare and cut-over :: the recovery key shown at the cut-over, after a reboot in between (the host was a cold start from the checkpoint enc-copied), is 56 characters and opens the disk (cryptsetup open --test-passphrase exit 0) |
| G11 | NOT RUN | | | | the server's parser for `cryptsetup luksDump` against a real LUKS2 volume |
| G12 | PASS | 2026-12-22 | b389b225 | CI run 51151642423 (E1), logs/e1.out line 693 and the cut-over log | `neo-preboot check` in the chroot :: neo-preboot check ran in the chroot of the new root (the cut-over boot checks accepted it) and passes on the new host |
| G13 | NOT RUN | | | | one failing program through `systemd-run --pipe` returns its error text and exit code |
| G14 | NOT RUN | | | | erasing the old disk with the real helper on a virtual disk |

## Doubts of the runbook author (T28-report.md) and the coordinator

| Item | Status | Date | Commit | Evidence | What |
| --- | --- | --- | --- | --- | --- |
| D1 | NOT RUN | | | | T36 deletes `install/state-lock/units.list` that the move reads (settled by reading) |
| D2 | PASS | 2026-12-22 | b389b225 | CI run 51151642423, logs/e1.out lines 347 and 493 | a reboot before `finish` returns to the old disk; `status` on the new disk says so :: after the cut-over and on the new disk status says: until finish, a reboot returns to the old disk (BootNext was one trial boot only) (the fix is 10c9321c) |
| D3 | PASS | 2026-12-22 | 901e95c1 | CI run 51146072463 (3e0799be), job enc-happy, logs/e2.out | which login names the unlock ssh accepts (the runbook says root) :: the unlock ssh accepts only root (the runbook says root): user@HOST and neo@HOST are refused, root@HOST works |
| D4 | NOT RUN | 2026-12-22 | 1b72b9f1 | unit tests preboot-cli.test.ts (c93fae32) | an auth key without the tag must not join silently :: an untagged key is refused and the node state removed: tested with a stand-in tailscale in unit tests; E4 proved the tagged key path on headscale; the untagged refusal against headscale was not run |
| D5 | PASS | 2026-12-22 | b389b225 | CI run 51151642423 (E1) and 51128723637 (P1) | two `debian` boot entries after `finish`: the old disk must not come first :: after finish exactly one debian entry, first in BootOrder, on the NEW ESP; no 'neod new disk' entry left; 'neod old disk' stays as the way back |
| D6 | NOT RUN | | | | `chk_uefi` strictness on this firmware |
| D7 | NOT RUN | | | | typed phrases that do not name the device (settled by reading) |
| D8 | NOT RUN | | | | `apt-get update` of the predownload on the old host |
| D9 | NOT RUN | | | | no abort command after prepare or copy |
| D10 | NOT RUN | | | | `neo-unlock recovery-kit`, `passwd`, `header-backup` on a preboot host |
| D11 | NOT RUN | | | | `finish` and a VM that is not set to autostart |
| D12 | NOT RUN | | | | `MODULES=most` on the old host, `dep` in the new root |
| D13 | NOT RUN | | | | following the runbook literally for P1 and E1: where reality differs |
