#!/usr/bin/env bash
# Prepares the QEMU harness (docs: README.md): downloads and verifies the Debian 13 amd64 cloud image against Debian's SHA512SUMS, makes the ssh key,
# the cloud-init seed, the UEFI variable store and the golden "NUC" disk (a sparse qcow2 of NEO_QEMU_NUC_GIB, default 120) and an empty USB disk file.
# Everything goes under $QC (default ~/git/neo-os/.superpowers/qemu-cache), never into the repository, and nothing touches a real disk.
#
#   setup.sh [--nuc-gib N] [--usb-gib N]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"

while [ $# -gt 0 ]; do
	case "$1" in
	--nuc-gib) NUC_DISK_GIB="${2:?}"; shift 2 ;;
	--usb-gib) USB_DISK_GIB="${2:?}"; shift 2 ;;
	*) die "usage: setup.sh [--nuc-gib N] [--usb-gib N]" ;;
	esac
done

[ "$(uname -s)" = Darwin ] || [ "$(uname -s)" = Linux ] || die "unsupported host"
qc_require_tools qemu-system-x86_64 qemu-img curl ssh-keygen expect
if [ "$(uname -s)" = Darwin ]; then qc_require_tools shasum hdiutil; else qc_require_tools sha512sum genisoimage; fi
qc_mkdirs

fetch() {
	say "Debian 13 genericcloud image and its SHA512SUMS"
	curl -sSfL -o "$DL/SHA512SUMS" "$DEB_URL/SHA512SUMS"
	if [ ! -f "$DL/$IMG_NAME" ]; then
		curl -sSfL -o "$DL/$IMG_NAME.part" "$DEB_URL/$IMG_NAME"
		mv "$DL/$IMG_NAME.part" "$DL/$IMG_NAME"
	fi
	local want got
	want="$(awk -v n="$IMG_NAME" '$2 == n { print $1 }' "$DL/SHA512SUMS")"
	[ -n "$want" ] || die "SHA512SUMS has no line for $IMG_NAME"
	got="$(if command -v sha512sum >/dev/null 2>&1; then sha512sum "$DL/$IMG_NAME"; else shasum -a 512 "$DL/$IMG_NAME"; fi | awk '{ print $1 }')"
	[ "$want" = "$got" ] || die "$IMG_NAME does not match Debian's SHA512SUMS (want $want, got $got): deleted, run setup.sh again"
	say "verified: sha512 $got"
}

keys() {
	[ -f "$SSH_KEY" ] || ssh-keygen -q -t ed25519 -N '' -C neo-qemu-harness -f "$SSH_KEY"
}

seed() {
	say "cloud-init seed (user $GUEST_USER, key login, console password)"
	local d
	d="$QC/seed-src"
	rm -rf "$d"
	mkdir -p "$d"
	printf 'instance-id: neo-host-1\nlocal-hostname: neo\n' >"$d/meta-data"
	{
		printf '#cloud-config\n'
		printf 'hostname: neo\n'
		printf 'users:\n'
		printf '  - name: %s\n' "$GUEST_USER"
		printf '    sudo: ALL=(ALL) NOPASSWD:ALL\n'
		printf '    shell: /bin/bash\n'
		printf '    lock_passwd: false\n'
		printf '    plain_text_passwd: %s\n' "$GUEST_PASSWORD"
		printf '    ssh_authorized_keys:\n'
		printf '      - %s\n' "$(cat "$SSH_KEY.pub")"
		printf 'ssh_pwauth: false\n'
		printf 'disable_root: true\n'
		printf 'growpart:\n  mode: auto\n  devices: ["/"]\n'
		printf 'package_update: false\n'
	} >"$d/user-data"
	rm -f "$QC/seed.iso" "$QC/seed.iso.dmg"
	if [ "$(uname -s)" = Darwin ]; then
		hdiutil makehybrid -quiet -iso -joliet -default-volume-name cidata -o "$QC/seed.iso" "$d"
	else
		genisoimage -quiet -output "$QC/seed.iso" -volid cidata -joliet -rock "$d"
	fi
	[ -f "$QC/seed.iso" ] || mv "$QC/seed.iso.iso" "$QC/seed.iso"
}

firmware() {
	say "UEFI firmware: edk2-x86_64-code.fd (read only) and a variable store"
	if [ "$(uname -s)" = Linux ]; then
		# the ovmf package (Debian, Ubuntu): the 4M images; copied under the names run.sh and the Mac use, into $QEMU_SHARE (= $QC/firmware)
		mkdir -p "$QEMU_SHARE"
		[ -f /usr/share/OVMF/OVMF_CODE_4M.fd ] || die "/usr/share/OVMF/OVMF_CODE_4M.fd is missing (apt install ovmf)"
		cp /usr/share/OVMF/OVMF_CODE_4M.fd "$QEMU_SHARE/edk2-x86_64-code.fd"
		cp /usr/share/OVMF/OVMF_VARS_4M.fd "$QEMU_SHARE/edk2-i386-vars.fd"
	fi
	[ -f "$QEMU_SHARE/edk2-x86_64-code.fd" ] || die "$QEMU_SHARE/edk2-x86_64-code.fd is missing (brew install qemu)"
	cp "$QEMU_SHARE/edk2-i386-vars.fd" "$QC/OVMF_VARS.template.fd"
}

disks() {
	say "golden NUC disk: $NUC_DISK_GIB GiB (sparse), USB disk file: $USB_DISK_GIB GiB (sparse)"
	if [ ! -f "$QC/disks/golden-debian13.qcow2" ]; then
		qemu-img convert -O qcow2 "$DL/$IMG_NAME" "$QC/disks/golden-debian13.qcow2"
		qemu-img resize -q "$QC/disks/golden-debian13.qcow2" "${NUC_DISK_GIB}G"
	fi
	[ -f "$QC/disks/usb-empty.qcow2" ] || qemu-img create -q -f qcow2 "$QC/disks/usb-empty.qcow2" "${USB_DISK_GIB}G"
}

fetch
keys
seed
firmware
disks
qc_footprint_check
say "done: $(du -sh "$QC" | awk '{ print $1 }') under $QC"
