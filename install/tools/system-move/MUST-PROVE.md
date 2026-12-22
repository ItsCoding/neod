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
| P1 | NOT RUN | | | | plain happy path: check, prepare, copy, cutover, reboot, trial, finish; `/boot` on p2, the ESP stub searches p2 |
| P2 | NOT RUN | | | | power cut during prepare (sfdisk, mkfs): old boots, prepare refuses, `--redo` works |
| P3 | NOT RUN | | | | power cut during copy pass 1 and 1b |
| P4 | NOT RUN | | | | power cut during cutover at steps 2 to 5 |
| P5 | NOT RUN | | | | power cut after the hold-back, before BootNext |
| P6 | NOT RUN | | | | power cut during the trial boot |
| P7 | NOT RUN | | | | power cut during finish |
| P8 | NOT RUN | | | | both disks after finish boot the new one, the old one is not mounted |
| P9 | NOT RUN | | | | only the new disk attached |
| P10 | NOT RUN | | | | only the old disk attached after finish |
| P11 | NOT RUN | | | | way back after changes on the new disk |
| P12 | PASS | 2026-12-22 | 1c7f152a | CI run 51017677384 (commit 9f57e577, KVM), job plain-misc, logs/p12.out | full old disk: check refuses, nothing written :: check refuses a full old root (free 1 GiB first), nothing written to the new disk |
| P13 | NOT RUN | | | | NVRAM reset after finish |
| P14 | NOT RUN | | | | downtime estimate against the measured cut-over (emulated) |
| E1 | NOT RUN | | | | encrypted happy path, unlock through the page, finish |
| E2 | NOT RUN | | | | unlock by ssh -p 2222 |
| E3 | NOT RUN | | | | unlock at the serial console |
| E4 | NOT RUN | | | | unlock environment over Tailscale (headscale), host node after boot |
| E5 | NOT RUN | | | | recovery key with dashes at the page |
| E6 | NOT RUN | | | | rate limits: 6 wrong from one address, 21 across page and ssh, the unlock log and Home |
| E7 | NOT RUN | | | | canary: raw scan of p1, p2, the reserve and every unpacked initramfs |
| E8 | NOT RUN | | | | kernel update: new image checked, pinned, next boot unlocks |
| E9 | NOT RUN | | | | broken input: the hook fails, old image kept, pin stays, next boot unlocks |
| E10 | NOT RUN | | | | power cut while locked during the trial boot |
| E11 | NOT RUN | | | | power cut during the encrypted cutover before the records |
| E12 | NOT RUN | | | | header backup, damaged header, restore from the unlock environment |
| E13 | NOT RUN | | | | way back from the encrypted new disk |
| E14 | NOT RUN | | | | house DNS while locked |
| E15 | NOT RUN | | | | image size and boot-to-page time (emulated) |

## Gates from the reviews (M2, M3)

| Item | Status | Date | Commit | Evidence | What |
| --- | --- | --- | --- | --- | --- |
| G1 | NOT RUN | | | | lean image (`MODULES=dep`) builds inside the chroot of the new root, boots; size and RAM while locked measured (target 512 MiB) |
| G2 | NOT RUN | | | | the kernel hooks exist after the move; BootNext boots the new disk; plain mode finds its root by UUID |
| G3 | NOT RUN | | | | package install in the chroot offline from the packages fetched before, and with a dangling resolv.conf |
| G4 | NOT RUN | | | | the cut-over verify on a real mount tree (/proc, /sys, NFS) |
| G5 | NOT RUN | | | | the leak check against a really discarded reserve |
| G6 | PASS | 2026-12-22 | 1c7f152a | CI run 51033068610 (commit 17be02fd, KVM), job gates, logs/g6.out | a separate /var/lib/docker partition is refused :: check and prepare refuse a separate /var/lib/docker partition, name it, and write nothing to the new disk |
| G7 | NOT RUN | | | | the page shows "opened" after the unlock (curl and a browser) |
| G8 | NOT RUN | | | | an open ssh menu session does not delay the boot |
| G9 | NOT RUN | | | | SIGKILL of a real cut-over followed by a rerun |
| G10 | NOT RUN | | | | the recovery key after a reboot between prepare and cut-over |
| G11 | NOT RUN | | | | the server's parser for `cryptsetup luksDump` against a real LUKS2 volume |
| G12 | NOT RUN | | | | `neo-preboot check` in the chroot |
| G13 | NOT RUN | | | | one failing program through `systemd-run --pipe` returns its error text and exit code |
| G14 | NOT RUN | | | | erasing the old disk with the real helper on a virtual disk |

## Doubts of the runbook author (T28-report.md) and the coordinator

| Item | Status | Date | Commit | Evidence | What |
| --- | --- | --- | --- | --- | --- |
| D1 | NOT RUN | | | | T36 deletes `install/state-lock/units.list` that the move reads (settled by reading) |
| D2 | NOT RUN | | | | a reboot before `finish` returns to the old disk; `status` on the new disk says so |
| D3 | NOT RUN | | | | which login names the unlock ssh accepts (the runbook says root) |
| D4 | NOT RUN | | | | an auth key without the tag must not join silently |
| D5 | NOT RUN | | | | two `debian` boot entries after `finish`: the old disk must not come first |
| D6 | NOT RUN | | | | `chk_uefi` strictness on this firmware |
| D7 | NOT RUN | | | | typed phrases that do not name the device (settled by reading) |
| D8 | NOT RUN | | | | `apt-get update` of the predownload on the old host |
| D9 | NOT RUN | | | | no abort command after prepare or copy |
| D10 | NOT RUN | | | | `neo-unlock recovery-kit`, `passwd`, `header-backup` on a preboot host |
| D11 | NOT RUN | | | | `finish` and a VM that is not set to autostart |
| D12 | NOT RUN | | | | `MODULES=most` on the old host, `dep` in the new root |
| D13 | NOT RUN | | | | following the runbook literally for P1 and E1: where reality differs |
