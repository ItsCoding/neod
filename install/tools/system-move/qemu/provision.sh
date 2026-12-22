#!/usr/bin/env bash
# Builds the base images of the two-disk scenarios from the Debian cloud image, step by step (each step can be run again after a failure):
#
#   provision.sh vms                 overlays of the golden disk for the old host and the NAS, both started with the cloud-init seed
#   provision.sh base                the stock kernel and the tools (guest/provision-base.sh of the state-lock harness), the host reboots
#   provision.sh lan                 the NAS segment address of the old host (192.168.77.2)
#   provision.sh nas                 the NFS server on the NAS VM
#   provision.sh install TARBALL     the release tarball (built by install/release/build.sh) into the guest, install.sh, owner, share, stacks, VM, backups
#   provision.sh prep                the runbook's own preparation: its packages, the release extracted in ~/.neo/deploy, the VM running and autostarting
#   provision.sh flatten             stops both VMs and flattens the two overlays to $BASE_NUC/$BASE_NAS candidates (provisioned-m5-*.qcow2)
#   provision.sh layout              copies the provisioned host onto a blank disk with the NUC's layout (ESP p1 + ext4 p2, SATA): $BASE_NUC
#
# After `layout` every scenario starts from overlays of $BASE_NUC and $BASE_NAS (scenarios.sh fresh). Waits are scripts, never chained sleeps.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
qc_mkdirs

cmd="${1:-}"
shift || true
case "$cmd" in
vms)
	stop_vms
	NEO_QEMU_NUC_BASE=golden-debian13.qcow2 bash "$SQ/disks.sh" fresh neo-host
	rm -f "$DISKS/nas.qcow2"
	qemu-img create -q -f qcow2 -b golden-debian13.qcow2 -F qcow2 "$DISKS/nas.qcow2"
	NEO_QEMU_SATA=0 bash "$SQ/boot.sh" nas --seed
	NEO_QEMU_SATA=0 bash "$SQ/boot.sh" nuc-nousb --seed --fresh-vars
	# the first boot takes cloud-init: the next step needs ssh
	run wait-ssh nas 1800
	wait_ssh 1800
	;;
base)
	old_boot="$(g cat /proc/sys/kernel/random/boot_id)"
	gs "$SQ/guest/provision-base.sh"
	# the host reboots into the stock kernel: wait for a boot with another id (a plain wait could meet the system that is still shutting down)
	waited=0
	new_boot=""
	until [ -n "$new_boot" ] && [ "$new_boot" != "$old_boot" ]; do
		new_boot="$(g cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
		[ "$new_boot" = "$old_boot" ] || [ -z "$new_boot" ] || break
		waited=$((waited + 5))
		[ "$waited" -lt 1800 ] || die "the host did not come back from its reboot"
		sleep 5
	done
	;;
lan)
	# the NAS segment: 192.168.77.2 on the second NIC (systemd-networkd, by MAC), so that the NFS share of the NAS answers
	gs "$SQ/guest/nuc-lan.sh"
	;;
nas)
	ns --script "$SQ/guest/provision-nas.sh"
	;;
install)
	tar="${1:?release tarball}"
	[ -f "$tar" ] || die "no tarball $tar"
	gput "$tar" /home/user/
	gput "$SQ/guest/neoapi.mjs" /home/user/harness/neoapi.mjs 2>/dev/null || {
		g mkdir -p /home/user/harness
		gput "$SQ/guest/neoapi.mjs" /home/user/harness/neoapi.mjs
	}
	gs "$SQ/guest/swap-release.sh" "$(basename "$tar")"
	gs "$M5_DIR/guest/install-neo.sh"
	gs "$M5_DIR/guest/wait-install.sh" 3600
	gs "$SQ/guest/owner-setup.sh"
	gs "$SQ/guest/provision-neo.sh"
	;;
prep)
	gs "$M5_DIR/guest/prep-runbook.sh"
	;;
flatten)
	stop_vms
	qemu-img convert -O qcow2 "$DISKS/nuc.qcow2" "$DISKS/provisioned-nuc.qcow2"
	qemu-img convert -O qcow2 "$DISKS/nas.qcow2" "$DISKS/nas-provisioned.qcow2"
	;;
layout)
	# relayout.sh boots the provisioned host with the blank disk as an extra disk, copies it, and checks that the copy boots as the SATA disk
	NEO_QEMU_SATA=0 bash "$SQ/relayout.sh" provisioned-nuc.qcow2 "${BASE_NUC%.qcow2}"
	;;
*) die "usage: provision.sh vms|base|nas|lan|install TARBALL|prep|flatten|layout" ;;
esac
