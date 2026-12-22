#!/usr/bin/env bash
# Shared helpers of the QEMU harness (setup.sh, run.sh, scenarios.sh). Sourced, never run.
#
# Everything the harness writes (images, downloads, logs, scratch disks) lives under $QC, outside the repository tree and git-ignored there.
# The harness only ever talks to a QEMU guest on localhost (ssh -p <forwarded port> 127.0.0.1) and only ever hands QEMU block files to the guest:
# the destructive tools (cryptsetup, parted, mkfs, wipefs, ...) run INSIDE the guest or the live ISO guest, never on the Mac.
#
# Footprint rule: the whole $QC folder stays below 45 GB (35 before the NUC layout runs: they keep a second checkpoint) (qc_footprint_check).

QC="${NEO_QEMU_CACHE:-$HOME/git/neo-os/.superpowers/qemu-cache}"
if [ "$(uname -s)" = Linux ]; then
	# on Linux setup.sh copies the firmware of the ovmf package to $QC/firmware under the names run.sh expects
	QEMU_SHARE="${NEO_QEMU_SHARE:-$QC/firmware}"
else
	QEMU_SHARE="${NEO_QEMU_SHARE:-/opt/homebrew/share/qemu}"
fi
HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$HARNESS_DIR/../../../.." && pwd)"

DL="$QC/downloads"
IMG_NAME=debian-13-genericcloud-amd64.qcow2
DEB_URL=https://cloud.debian.org/images/cloud/trixie/latest

# the virtual size of the main disk ("NUC") and of the USB disk. Sparse: only what the guest writes is allocated on the Mac.
NUC_DISK_GIB="${NEO_QEMU_NUC_GIB:-120}"
USB_DISK_GIB="${NEO_QEMU_USB_GIB:-16}"
GUEST_USER=user
GUEST_PASSWORD='nuc-console-pw-1'
SSH_KEY="$QC/ssh/id_ed25519"
FOOTPRINT_CAP_GIB="${NEO_QEMU_CAP_GIB:-45}"

# The accelerator of every guest: KVM when /dev/kvm is usable (a GitHub x64 runner), else TCG (an Apple-silicon Mac). NEO_QEMU_ACCEL=tcg|kvm forces one.
# Every number a run prints is measured with one of the two; qc_accel_name says which.
qc_accel_name() {
	case "${NEO_QEMU_ACCEL:-auto}" in
	kvm) printf KVM ;;
	tcg) printf TCG ;;
	*) if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then printf KVM; else printf TCG; fi ;;
	esac
}
qc_accel() {
	if [ "$(qc_accel_name)" = KVM ]; then printf kvm; else printf 'tcg,thread=multi'; fi
}

die() {
	printf 'qemu-harness: %s\n' "$*" >&2
	exit 1
}
say() { printf '==> %s\n' "$*"; }

# The Mac is never a target: this folder's scripts refuse anything but Darwin or Linux hosts that have the QEMU binaries, and they never touch /dev.
qc_require_tools() {
	local t
	for t in "$@"; do
		command -v "$t" >/dev/null 2>&1 || die "the tool $t is missing"
	done
}

qc_mkdirs() {
	mkdir -p "$QC" "$DL" "$QC/ssh" "$QC/run" "$QC/logs" "$QC/disks" "$QC/iso" "$QC/results"
}

# kilobytes actually allocated under $QC
qc_footprint_kib() {
	du -sk "$QC" | awk '{ print $1 }'
}

qc_footprint_check() {
	local kib
	kib="$(qc_footprint_kib)"
	if [ "$kib" -gt $((FOOTPRINT_CAP_GIB * 1024 * 1024)) ]; then
		die "$QC holds $((kib / 1024 / 1024)) GiB, more than the cap of $FOOTPRINT_CAP_GIB GiB: delete scratch disks (run.sh clean)"
	fi
}

# the ssh port of a VM name (set at start; kept in its run folder)
vm_dir() { printf '%s/run/%s' "$QC" "$1"; }
vm_port() { cat "$(vm_dir "$1")/ssh-port" 2>/dev/null || printf 2222; }

# ssh to the guest on localhost only. The host key changes with every fresh disk: it is not recorded.
vm_ssh_opts() {
	printf '%s\n' -i "$SSH_KEY" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=10 -o ServerAliveInterval=30 -o BatchMode=yes
}

vm_ssh() { # name command...
	local name="$1" port opts
	shift
	port="$(vm_port "$name")"
	opts=()
	while read -r o; do opts+=("$o"); done < <(vm_ssh_opts)
	ssh "${opts[@]}" -p "$port" "$GUEST_USER@127.0.0.1" "$@"
}

vm_scp_to() { # name local remote
	local name="$1" port opts
	port="$(vm_port "$name")"
	opts=()
	while read -r o; do opts+=("$o"); done < <(vm_ssh_opts)
	scp "${opts[@]}" -P "$port" -r "$2" "$GUEST_USER@127.0.0.1:$3"
}

vm_scp_from() { # name remote local
	local name="$1" port opts
	port="$(vm_port "$name")"
	opts=()
	while read -r o; do opts+=("$o"); done < <(vm_ssh_opts)
	scp "${opts[@]}" -P "$port" -r "$GUEST_USER@127.0.0.1:$2" "$3"
}

now_s() { date +%s; }
