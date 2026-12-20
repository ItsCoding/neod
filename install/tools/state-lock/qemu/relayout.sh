#!/usr/bin/env bash
# Makes a golden disk with the partition layout of a small PC (E3b review 14, I3): GPT, partition 1 = EFI system partition (vfat), partition 2 = the ext4 root, behind
# it free room, on a SATA SSD (run.sh --sata). Scaled: the disk is $NEO_QEMU_NUC_GIB (120) GiB instead of 512 GB, the start sectors and the order are the model's.
# The result is $QC/disks/provisioned-nuc-layout.qcow2 (a base image; disks.sh fresh uses it when NEO_QEMU_NUC_BASE=provisioned-nuc-layout.qcow2, with NEO_QEMU_SATA=1).
#
#   relayout.sh [BASE_IMAGE=provisioned-nuc.qcow2] [NAME=provisioned-nuc-layout]
#
# Boots the provisioned NUC (and the NAS) from fresh overlays, copies the running host onto a second blank disk (guest/relayout.sh), shuts down, and proves the
# copy boots as the main SATA disk (ssh answers, the lsblk layout is printed).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
qc_mkdirs
base="${1:-provisioned-nuc.qcow2}"
name="${2:-provisioned-nuc-layout}"
D="$QC/disks"
target="$D/$name.qcow2"
[ ! -e "$target" ] || die "$target exists: delete it first"
bash "$HERE/run.sh" stop neo-host --wait 300 >/dev/null 2>&1 || true
bash "$HERE/run.sh" stop nas --wait 120 >/dev/null 2>&1 || true
NEO_QEMU_NUC_BASE="$base" bash "$HERE/disks.sh" fresh all
qemu-img create -q -f qcow2 "$target" "${NUC_DISK_GIB}G"
bash "$HERE/boot.sh" nas
bash "$HERE/boot.sh" neo-host --fresh-vars --extra "$target"
bash "$HERE/run.sh" wait-ssh neo-host 2400
bash "$HERE/vmssh.sh" neo-host --put "$HERE/guest/relayout.sh" /home/user/relayout.sh >/dev/null
bash "$HERE/vmssh.sh" neo-host sudo bash /home/user/relayout.sh 2>&1 | tee "$QC/logs/relayout-$name.log"
grep -q RELAYOUT-DONE "$QC/logs/relayout-$name.log" || die "the copy did not finish (see $QC/logs/relayout-$name.log)"
bash "$HERE/run.sh" stop neo-host --wait 300
bash "$HERE/run.sh" stop nas --wait 120
# it must boot as the main disk, on SATA
NEO_QEMU_NUC_BASE="$name.qcow2" bash "$HERE/disks.sh" fresh all
NEO_QEMU_SATA=1 bash "$HERE/boot.sh" nas
NEO_QEMU_SATA=1 bash "$HERE/boot.sh" neo-host --fresh-vars
bash "$HERE/run.sh" wait-ssh neo-host 1500
bash "$HERE/vmssh.sh" neo-host 'lsblk -o NAME,SIZE,TYPE,FSTYPE,UUID,LABEL,PARTTYPENAME,DISC-GRAN,DISC-MAX,DISC-ZERO,ROTA; findmnt -no SOURCE / /boot/efi; sudo parted -ms /dev/sda unit s print' | tee -a "$QC/logs/relayout-$name.log"
bash "$HERE/run.sh" stop neo-host --wait 300
bash "$HERE/run.sh" stop nas --wait 120
say "$target is the golden NUC disk with the NUC's layout"
