#!/usr/bin/env bash
# Scratch disks of the harness (all files under $QC/disks; the VMs must be stopped).
#
#   disks.sh fresh [neo-host|nas|usb|nvme|all]  new overlays on the provisioned images (provisioned-nuc, or $NEO_QEMU_NUC_BASE, nas-provisioned, usb-empty); the old ones are deleted.
#                                        nvme: a new empty sparse nvme.qcow2 of NEO_QEMU_NVME_GIB (default 240), the new system disk of a move (run.sh --nvme)
#   disks.sh save TAG                    copies the current nuc, nas, usb and nvme disks (the files under $QC/disks) to TAG-*.qcow2 (a checkpoint inside a scenario)
#   disks.sh load TAG                    puts a checkpoint back as the current disks
#   disks.sh drop TAG                    deletes a checkpoint
#   disks.sh list                        sizes (what is actually allocated)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
D="$QC/disks"
cmd="${1:-list}"
shift || true

NVME_GIB="${NEO_QEMU_NVME_GIB:-240}"
# the files of one machine set under $D (the NUC VM "neo-host" uses nuc.qcow2): what fresh makes and what save, load and drop carry
DISK_FILES=(nuc nas usb nvme)
overlay() { # backing new
	rm -f "$D/$2"
	qemu-img create -q -f qcow2 -b "$1" -F qcow2 "$D/$2"
}
running_any() {
	local n
	for n in neo-host nas; do
		[ "$(bash "$HERE/run.sh" status "$n")" = stopped ] || die "$n is running: stop it first"
	done
}

case "$cmd" in
fresh)
	running_any
	what="${1:-all}"
	if [ "$what" = neo-host ] || [ "$what" = all ]; then overlay "${NEO_QEMU_NUC_BASE:-provisioned-nuc.qcow2}" nuc.qcow2; fi
	if [ "$what" = nas ] || [ "$what" = all ]; then overlay nas-provisioned.qcow2 nas.qcow2; fi
	if [ "$what" = usb ] || [ "$what" = all ]; then overlay usb-empty.qcow2 usb.qcow2; fi
	if [ "$what" = nvme ] || [ "$what" = all ]; then
		rm -f "$D/nvme.qcow2"
		qemu-img create -q -f qcow2 "$D/nvme.qcow2" "${NVME_GIB}G"
	fi
	;;
save)
	running_any
	tag="${1:?tag}"
	for f in "${DISK_FILES[@]}"; do
		[ -f "$D/$f.qcow2" ] || continue
		# an APFS clone (instant, no space) where the file system has one
		cp -c "$D/$f.qcow2" "$D/$tag-$f.qcow2" 2>/dev/null || cp "$D/$f.qcow2" "$D/$tag-$f.qcow2"
	done
	qc_footprint_check
	;;
load)
	running_any
	tag="${1:?tag}"
	for f in "${DISK_FILES[@]}"; do
		[ -f "$D/$tag-$f.qcow2" ] || continue
		rm -f "$D/$f.qcow2"
		cp -c "$D/$tag-$f.qcow2" "$D/$f.qcow2" 2>/dev/null || cp "$D/$tag-$f.qcow2" "$D/$f.qcow2"
	done
	;;
drop)
	tag="${1:?tag}"
	for f in "${DISK_FILES[@]}"; do rm -f "$D/$tag-$f.qcow2"; done
	;;
list) du -sk "$D"/*.qcow2 | awk '{ printf "%8.2f GiB  %s\n", $1 / 1048576, $2 }'; du -sh "$QC" ;;
*) die "usage: disks.sh fresh|save|load|drop|list" ;;
esac
