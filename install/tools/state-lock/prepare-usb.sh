#!/usr/bin/env bash
# Phase 1 of the conversion, remote (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 7): format the USB SSD as LUKS2 with the
# owner's new password, copy the state to it and verify the copy. Run from an ssh session on the host, from the extracted release:
#
#   sudo bash install/tools/state-lock/readable-root.sh prepare     once, first (ssh keys, the lock page's certificate)
#   sudo bash install/tools/state-lock/prepare-usb.sh --usb /dev/sdX [--list FILE] [--login NAME] [--ready-for-visit]
#   sudo bash install/tools/state-lock/prepare-usb.sh --usb /dev/sdX --refresh    a newer snapshot onto the volume made before
#   sudo bash install/tools/state-lock/prepare-usb.sh --usb /dev/sdX --erase-old-copy   start over on a disk that holds an earlier copy
#
# The device is always named by the operator, never guessed. It must be a whole Linux disk on the USB bus, not mounted, not the disk that holds
# `/`; if it holds anything the operator types its serial (always: the serial is the confirmation). This is run through ssh, not through neo:
# the copy stops neo. Refuses on anything but Linux and as anything but root. Nothing on the host is changed before the confirmations; the
# USB disk is the only thing written until copy.sh stops the services (which asks again).
#
# Before anything is written to the USB disk, in every mode, it is looked at (review 11, I1): a LUKS volume there may be the copy of an earlier
# phase 1 and, after a stop inside a visit's window, the ONLY full copy of the state. A LUKS disk is never formatted without --erase-old-copy, which
# asks its password, opens it read-only and refuses while it carries the window marker (STATE=window or ready); a neo copy without the marker is
# erased only after a second typed phrase. The root's marker is checked first (conv_host_preflight).
set -euo pipefail

TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
# shellcheck source-path=SCRIPTDIR
. "$TOOLS/common.sh"
INSTALL="$(cd "$TOOLS/../.." && pwd)"

USB=
LIST="$INSTALL/state-lock/binds.list"
COPY_ARGS=()
REFRESH=0
ERASE_OLD=0
MOUNT_POINT=/mnt/neo-staging
S_OPEN=0
S_MNT=0
USB_NEO_COPY=0
ERASE_PHRASE="erase the old copy"

usage() {
	conv_die "usage: prepare-usb.sh --usb /dev/sdX [--list binds.list] [--login NAME] [--ready-for-visit] [--refresh | --erase-old-copy]"
}

# Only the look inside (inspect_usb) is closed here; after a failed copy the volume stays open on purpose (the message says so).
on_exit() {
	conv_exit_rc "$?"
	set +e
	[ "$S_MNT" = 1 ] && umount "$(conv_path "$MOUNT_POINT")" 2>/dev/null
	[ "$S_OPEN" = 1 ] && cryptsetup close "$CONV_STAGING_MAPPER" 2>/dev/null
	exit "$CONV_RC"
}

check_usb() {
	conv_block_device "$USB" "--usb"
	[ "$(conv_lsfield TYPE "$USB")" = disk ] || conv_die "--usb must be a whole disk such as /dev/sdb, not a partition ($USB)."
	[ "$(conv_lsfield TRAN "$USB")" = usb ] || conv_die "$USB is not on the USB bus (lsblk TRAN says: $(conv_lsfield TRAN "$USB")). Only a USB disk is accepted."
	conv_device_mounted "$USB" && conv_die "$USB or one of its partitions is mounted. Unmount it first."
	local root_src root_disk
	root_src="$(findmnt -no SOURCE / | head -n 1)"
	root_disk="$(conv_parent_disk "$root_src")"
	[ "$USB" != "$root_disk" ] && [ "$USB" != "$root_src" ] || conv_die "$USB is the disk that holds this host's root file system."
	# any disk below the root's source (LVM, dm-crypt) too
	if lsblk -nro NAME "$USB" 2>/dev/null | grep -qx "$(basename "$root_src")"; then
		conv_die "$USB holds the root file system $root_src."
	fi
	[ ! -e "$(conv_path /dev/mapper/$CONV_STAGING_MAPPER)" ] || conv_die "/dev/mapper/$CONV_STAGING_MAPPER is already open. Close it (cryptsetup close $CONV_STAGING_MAPPER) or use --refresh."
}

serial_of() {
	local s
	s="$(conv_lsfield SERIAL "$USB")"
	[ -n "$s" ] || s="$(basename "$USB")"
	printf '%s' "$s"
}

describe_usb() {
	printf '  device : %s\n  model  : %s\n  serial : %s\n  size   : %s bytes\n' "$USB" "$(conv_lsfield MODEL "$USB")" "$(conv_lsfield SERIAL "$USB")" "$(conv_lsfield SIZE "$USB")"
	if conv_device_empty "$USB"; then printf '  content: empty\n'; else printf '  content: NOT EMPTY (%s, %s lines in lsblk)\n' "$(conv_lsfield FSTYPE "$USB")" "$(lsblk -nro NAME "$USB" | wc -l | tr -d '[:space:]')"; fi
}

# Whether the USB disk is a LUKS volume: cryptsetup's answer, and also what lsblk and blkid -p say about its signature. An isLuks that is wrong or
# unclear must never send a copy of an earlier phase 1 into the format path (review final 2, N1).
usb_is_luks() {
	local t
	conv_is_luks "$USB" && return 0
	[ "$(conv_lsfield FSTYPE "$USB")" != crypto_LUKS ] || return 0
	t="$(blkid -p -o export -- "$USB" 2>/dev/null | sed -n 's/^TYPE=//p' | head -n 1 || true)"
	[ "$t" != crypto_LUKS ] || return 0
	return 1
}

# What the USB disk holds, read before anything is written to it (see the head of this file). Leaves CONV_PASSWORD set to the volume's password
# (--refresh opens it with that) and USB_NEO_COPY=1 when it holds an earlier phase 1's copy.
inspect_usb() {
	local mp state
	if ! usb_is_luks; then
		[ "$REFRESH" = 0 ] || conv_die "$USB is not a LUKS volume: --refresh needs the volume of an earlier run."
		return 0
	fi
	if [ "$REFRESH" = 0 ] && [ "$ERASE_OLD" = 0 ]; then
		conv_die "$USB is already a LUKS volume: most likely the copy of an earlier phase 1, and after a stop inside a visit's window it can be the ONLY full copy of the NUC's state. It is not formatted without a look inside. To update that copy: --refresh. To erase it and start over: add --erase-old-copy (it asks the volume's password first, and never erases a volume that carries the window marker). Nothing was changed."
	fi
	conv_say "looking inside the volume on $USB (read only) before anything is written to it"
	conv_ask_password "Password of the volume that is on $USB now: "
	conv_luks_open "$USB" "$CONV_STAGING_MAPPER" --readonly ||
		conv_die "the volume on $USB did not open (wrong password, or not a volume of phase 1), so it cannot be checked for the window marker. Nothing was changed. A disk that you are sure holds nothing you need can be wiped by hand first (wipefs -a $USB)."
	S_OPEN=1
	mp="$(conv_path "$MOUNT_POINT")"
	mkdir -p "$mp"
	mount -o ro "$(conv_path /dev/mapper/$CONV_STAGING_MAPPER)" "$mp" ||
		conv_die "the volume on $USB opened but does not mount, so it cannot be checked for the window marker. Nothing was changed."
	S_MNT=1
	state="$(conv_window_state "$mp/$CONV_WINDOW_USB_FILE")"
	if [ -n "$state" ] || [ -e "$mp/.neo-staging" ] || [ -e "$mp/manifest.tsv" ] || [ -e "$mp/manifest.final.tsv" ]; then USB_NEO_COPY=1; fi
	local volume_note=0
	[ ! -e "$mp/volume-copy.done" ] || volume_note=1
	umount "$mp"
	S_MNT=0
	cryptsetup close "$CONV_STAGING_MAPPER"
	S_OPEN=0
	[ "$volume_note" = 0 ] || conv_die "the USB volume carries volume-copy.done: a rollback.sh --from volume did not finish and this volume may hold the only copy of what neo wrote since the conversion. It was not written to, in no mode and with no option. Boot the live stick and run rollback.sh again (--from volume while the encrypted partition exists; --no-state-part --from usb when it is gone), see docs/encrypted-state.md."
	case "$state" in
	window | ready)
		conv_die "the USB volume carries the window marker $CONV_WINDOW_USB_FILE (STATE=$state): a conversion stopped inside its window and this volume holds the only full copy of the state (or, with STATE=ready, the copy a stop after step 5 left). It was not written to, in no mode and with no option. Boot the live stick and run rollback.sh (docs/encrypted-state.md)."
		;;
	esac
}

format_usb() {
	conv_ask_new_password
	conv_say "formatting $USB as LUKS2 (argon2id, 512 MiB, about 2 s) and creating the file system"
	wipefs --all -- "$USB"
	conv_luks_format "$USB"
	conv_luks_open "$USB" "$CONV_STAGING_MAPPER" --allow-discards
	mkfs.ext4 -q -m 0 -L neo-staging "$(conv_path /dev/mapper/$CONV_STAGING_MAPPER)"
}

mount_staging() {
	mkdir -p "$(conv_path "$MOUNT_POINT")"
	chmod 0700 "$(conv_path "$MOUNT_POINT")"
	mount "$(conv_path /dev/mapper/$CONV_STAGING_MAPPER)" "$(conv_path "$MOUNT_POINT")"
}

main() {
	trap on_exit EXIT
	while [ $# -gt 0 ]; do
		case "$1" in
		--usb) USB="${2:-}"; shift 2 ;;
		--list) LIST="${2:-}"; shift 2 ;;
		--login) COPY_ARGS+=(--login "${2:-}"); shift 2 ;;
		--ready-for-visit) COPY_ARGS+=(--ready-for-visit); shift ;;
		--refresh) REFRESH=1; shift ;;
		--erase-old-copy) ERASE_OLD=1; shift ;;
		*) usage ;;
		esac
	done
	[ -n "$USB" ] || usage
	[ "$REFRESH" = 0 ] || [ "$ERASE_OLD" = 0 ] || conv_die "--refresh and --erase-old-copy exclude each other."
	conv_require_linux_root
	check_usb

	conv_say "checking the host before anything is written to $USB"
	local problems
	if ! problems="$(conv_host_preflight "$LIST" "$TOOLS")"; then
		printf '%s\n' "$problems" >&2
		conv_die "the host is not ready for the conversion (see above). Nothing was changed."
	fi
	conv_backup_warn "$(conv_path "")"
	local kib size_bytes
	kib="$(conv_state_kib "$LIST")"
	size_bytes="$(lsblk -bdno SIZE "$USB" | head -n 1 | tr -d '[:space:]')"
	[ "${size_bytes:-0}" -ge $((kib * 1024 * 12 / 10 + 256 * 1024 * 1024)) ] ||
		conv_die "$USB is too small: the state is $kib KiB and the USB disk needs 1.2 x that plus room for the file system (it has $size_bytes bytes)."

	# the USB disk, looked at read only before anything is written to it, in every mode (review 11, I1)
	inspect_usb
	if [ "$REFRESH" = 1 ]; then
		conv_say "refreshing the copy on the volume made before"
		conv_luks_open "$USB" "$CONV_STAGING_MAPPER" --allow-discards || conv_die "the volume did not open (wrong password?). Nothing was changed."
	else
		describe_usb
		local erase=""
		[ "$USB_NEO_COPY" = 0 ] || erase="
It holds the copy of an earlier phase 1 (no window marker): that copy is ERASED too."
		conv_confirm "$(serial_of)" "ALL OF $USB WILL BE ERASED and become the encrypted copy of this host's state.$erase
Type the serial number above to confirm that this is the right disk."
		if [ "$USB_NEO_COPY" = 1 ]; then
			conv_confirm "$ERASE_PHRASE" "The earlier copy on $USB is erased now (--erase-old-copy). Keep it instead if a visit stopped and you have not run rollback.sh."
		fi
		format_usb
	fi
	mount_staging
	if [ "$REFRESH" != 1 ]; then : >"$(conv_path "$MOUNT_POINT")/.neo-staging"; fi

	local rc=0
	bash "$TOOLS/copy.sh" --staging "$(conv_path "$MOUNT_POINT")" --list "$LIST" ${COPY_ARGS[@]+"${COPY_ARGS[@]}"} || rc=$?
	if [ "$rc" -ne 0 ]; then
		conv_warn "the copy did not finish (exit $rc). The USB volume stays open at $MOUNT_POINT: run copy.sh again, or prepare-usb.sh --refresh later."
		return "$rc"
	fi
	umount "$(conv_path "$MOUNT_POINT")"
	cryptsetup close "$CONV_STAGING_MAPPER"
	conv_say "done. The USB disk is closed. Unplug it and take it to the NUC with the live stick (docs/encrypted-state.md)."
	conv_done
}

main "$@"
