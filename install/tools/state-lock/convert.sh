#!/usr/bin/env bash
# Phase 2 of the conversion, at the NUC, from the live stick (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 7; plan Task 11).
# Guided: every step prints what it will do and waits for Enter; the first destructive step needs a typed phrase that names the risk of the window it
# opens. Any failed check stops the script, and the USB volume stays the rollback (rollback.sh).
#
#   convert.sh --list-devices                      what lsblk sees (to choose the two arguments)
#   convert.sh --root /dev/sdXN --usb /dev/sdY     --root: the NUC's root partition, --usb: the USB disk phase 1 filled
#
# Never guesses a disk and never runs on anything but Linux. The root partition must carry the UUID that phase 1 recorded in conversion.env.
#
# The state of this NUC (hundreds of GB) does not fit the 64 GiB root it is shrunk to, so the plaintext state has to leave the root BEFORE the shrink
# (review 9, C1). The order is therefore:
#
#   1  open the USB volume (password), read conversion.env, ask the new password, check the NUC root (read only): UUID, e2fsck -fn, no lock configured
#      yet, kernel and fstab present, no bind target on its own partition, no swap partition, the root WITHOUT its state fits 64 GiB, GPT with the
#      root last, room for the new partition, the lockout check, a successful backup of every stack and VM less than 24 hours old
#   2  save what step 3 removes (NAS units, swapfile list, enabled units) to the USB volume, final sync from the powered-off root to the USB volume
#      (--delete), manifest of the root, USB closed and opened again (cold), and verified against the manifest from the device itself
#   3  THE WINDOW OPENS (typed phrase: the USB is the only full on-site copy until step 5 verifies the new volume): backup records checked again on the
#      USB copy, THE WINDOW MARKER written to the USB volume and to the root (synced) with the hold-back drop-ins on the root (nothing that uses the
#      state starts on a NUC booted from the half-emptied disk, review 11, m-6), then the bind targets on the root are emptied (never the folders),
#      the old swapfile wiped, the NAS units removed, fstrim
#   4  e2fsck -f, resize2fs to 64 GiB, shrink the partition (parted), e2fsck again, the kernel sees the new size, then THE SCRUB of the shrunk root
#      (review 14, I1: the old plaintext must not stay in blocks that the new file system calls free): zeros over the 16 MiB behind the file system,
#      e2fsck -fD (directory blocks rebuilt, no deleted names left in them), the journal removed (an old copy of a block can stay in it), zeros over
#      every free block (dd until the disk is full), fstrim, the journal back, e2fsck again; boot files still there
#   5  the new partition (chosen by its start, never by its number), ZEROS over all of it (blkdiscard -z, or dd: TRIM is not trusted to give zeros,
#      the new partition covers most of the old root), luksFormat (same parameters, same password as the USB volume),
#      recovery key in keyslot 1, mkfs.ext4, copy the bind sources from the USB volume, the volume closed and opened again (cold) and verified against
#      the manifest THEN THE WINDOW CLOSES; binds.created, the recovery files, the 8 GiB swapfile (CONV_SWAP_GIB in common.sh), the NAS units, a header backup on the USB volume,
#      header-backup.pending next to neo.db (Home asks for the copy on the NAS until `sudo neo-unlock header-backup` made it);
#      the marker goes from STATE=window to STATE=ready (the USB volume's first, then the root's)
#   6  /etc/neo/state-lock.conf, the units and drop-ins, the lockout check, the default target (wire-root.sh); the markers are removed by it, the
#      USB volume's first and the root's last, with the hold-back
#   7  the BIOS check, the recovery key, the first-boot list, reboot
#
# A stop between step 3 and step 5 leaves a root without its state: rollback.sh restores it from the USB volume. A run that finds the marker (on the
# USB volume or on the root) refuses at once, before it writes anything: it never syncs a half-emptied root over the USB copy and never replaces its
# manifest (review 10, N1). There is no resume: rollback.sh, a normal boot, phase 1 again (prepare-usb.sh --refresh), convert.sh again.
set -euo pipefail

TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
# shellcheck source-path=SCRIPTDIR
. "$TOOLS/common.sh"

ROOT_PART=
USB=
STAGING_DIR=/mnt/neo-staging
ROOT_DIR=/mnt/neo-root
NEW_DIR=/mnt/neo-newstate
MARGIN_BYTES=$((16 * 1024 * 1024))
ONE_MIB=$((1024 * 1024))
# where the run is, for the message of a stop: before (nothing deleted yet), window (step 3 to 5), ready (the volume is whole), wired
PHASE=before
WINDOW_PHRASE="the USB is the only copy"
S_STAGING_OPEN=0
S_STAGING_MNT=0
S_ROOT_MNT=0
S_NEW_OPEN=0
S_NEW_MNT=0
EXEMPT_STACKS=
LIST=
LIST_UNITS=
LOGIN=
INSTALL_DIR=
TARGET_GIB=64
DISK=
ROOT_NUM=
NEW_PART=
NEW_PART_START=
NEW_PART_END=
NEW_PARTUUID=
RECOVERY_KEY=
USB_PASSWORD=
NEW_PASSWORD=
# 1 while the root's ext4 journal is removed for the scrub of step 4 (cleanup puts it back when the run stops there)
JOURNAL_OFF=0
ZERO_FILL=.neo-zero-fill
# the most that may be free after the zero fill (the kernel's own free-block count, in KiB): a handful of blocks the allocator keeps, nothing like a missed region
ZERO_FILL_LEFT_KIB=4096
# where the root partition ended before step 4 shrank it (bytes, inclusive), for the slack that no new partition covers (review 15, N3)
OLD_ROOT_END=

p() { conv_path "$1"; }

usage() { conv_die "usage: convert.sh --list-devices | --root /dev/sdXN --usb /dev/sdY"; }

# ---- tear down, in reverse; never deletes anything ----
cleanup() {
	conv_exit_rc "$?"
	set +e
	[ "$S_NEW_MNT" = 1 ] && umount "$(p "$NEW_DIR")" 2>/dev/null
	[ "$S_NEW_OPEN" = 1 ] && cryptsetup close "$CONV_STATE_MAPPER" 2>/dev/null
	[ "$S_ROOT_MNT" = 1 ] && umount "$(p "$ROOT_DIR")" 2>/dev/null
	[ "$S_STAGING_MNT" = 1 ] && umount "$(p "$STAGING_DIR")" 2>/dev/null
	[ "$S_STAGING_OPEN" = 1 ] && cryptsetup close "$CONV_STAGING_MAPPER" 2>/dev/null
	# a stop inside the scrub of step 4: the file system is unmounted by now, the journal goes back (rollback.sh does it too, should this fail)
	if [ "$JOURNAL_OFF" = 1 ]; then
		if conv_ensure_journal "$ROOT_PART"; then
			JOURNAL_OFF=0
		else
			conv_warn "the journal of $ROOT_PART could not be put back (it is removed for the scrub of step 4). rollback.sh puts it back; by hand: tune2fs -O has_journal $ROOT_PART, then e2fsck -f $ROOT_PART."
		fi
	fi
	if [ "$CONV_RC" -ne 0 ]; then
		case "$PHASE" in
		window)
			conv_warn "convert.sh stopped (exit $CONV_RC) INSIDE THE WINDOW: the state is gone from the root, or part of it, and the new volume is not finished. The USB volume holds the only full copy: do not wipe or unplug it. The window marker stays on both disks, so no tool writes to the USB volume now. Run rollback.sh (add --no-state-part when there is no encrypted partition yet, or --state-part /dev/sdXM) to restore the root from it. To convert again: after a normal boot (neo puts the lock page's certificate back) run phase 1 once more (prepare-usb.sh --refresh), then convert.sh at the next visit."
			;;
		ready)
			conv_warn "convert.sh stopped (exit $CONV_RC) after step 5: the new volume is whole and verified (the markers say STATE=ready), the root is not wired yet. Finish by hand with wire-root.sh (docs/encrypted-state.md), or run rollback.sh. Do not wipe the USB disk."
			;;
		wired)
			conv_warn "convert.sh stopped (exit $CONV_RC) after the wiring of the root: the state is in the verified new volume and on the USB volume."
			;;
		*)
			conv_warn "convert.sh stopped (exit $CONV_RC) before the window: this run deleted nothing on the root. Do not wipe the USB disk; read the message above."
			;;
		esac
	fi
	exit "$CONV_RC"
}

partdev() { # disk number
	case "$1" in *nvme* | *mmcblk*) printf '%sp%s' "$1" "$2" ;; *) printf '%s%s' "$1" "$2" ;; esac
}

parted_field() { # partition number, field (2 start, 3 end) -> bytes without the B
	parted -ms "$DISK" unit B print 2>/dev/null | awk -F: -v n="$1" -v f="$2" '$1 == n { sub(/B$/, "", $f); print $f }'
}

# "<number> <start> <end> <size>" in bytes of every partition of the disk
parted_rows() {
	parted -ms "$DISK" unit B print 2>/dev/null | awk -F: '$1 ~ /^[0-9]+$/ { s = $2; e = $3; z = $4; sub(/B$/, "", s); sub(/B$/, "", e); sub(/B$/, "", z); print $1, s, e, z }'
}

# What the kernel itself says about a partition (not what parted wrote): start and size in bytes, from /sys/class/block (512 byte sectors)
kernel_start() { local f; f="$(p "/sys/class/block/$(basename "$1")/start")"; [ -r "$f" ] && echo $(($(tr -d '[:space:]' <"$f") * 512)); }
kernel_size() { local f; f="$(p "/sys/class/block/$(basename "$1")/size")"; [ -r "$f" ] && echo $(($(tr -d '[:space:]' <"$f") * 512)); }

require_tools() {
	local t
	for t in cryptsetup parted resize2fs e2fsck rsync blkdiscard blkid systemctl mkfs.ext4 lsblk findmnt partprobe chroot openssl mkswap fallocate shred fstrim tune2fs dumpe2fs dd mount umount awk sqlite3 getfattr stat; do
		command -v "$t" >/dev/null 2>&1 || conv_die "the tool $t is missing on this live system."
	done
	# perl proves that a non-ASCII password is in Unicode normal form C (common.sh, conv_secret_is_nfc). Not fatal here: an ASCII password does not need
	# it, and a password that does is refused when it is typed, before anything is changed (review final 2, N3). Said now, before the password prompt.
	if ! perl -MEncode -MUnicode::Normalize -e 1 </dev/null >/dev/null 2>&1; then
		conv_warn "this stick has no working perl with Unicode::Normalize (perl -MEncode -MUnicode::Normalize -e 1 fails). A password of plain ASCII characters works; one with accents or other non-ASCII characters is refused, because it cannot be proved to be in normal form C. The stick image should be rebuilt."
	fi
}

# ---- step 1 ----
check_devices() {
	conv_block_device "$ROOT_PART" "--root"
	[ "$(conv_lsfield TYPE "$ROOT_PART")" = part ] || conv_die "--root must be a partition such as /dev/sda2, not a whole disk ($ROOT_PART)."
	conv_block_device "$USB" "--usb"
	[ "$(conv_lsfield TYPE "$USB")" = disk ] || conv_die "--usb must be the whole USB disk such as /dev/sdb ($USB)."
	[ "$(conv_lsfield TRAN "$USB")" = usb ] || conv_die "$USB is not on the USB bus."
	DISK="$(conv_parent_disk "$ROOT_PART")"
	[ "$DISK" != "$USB" ] || conv_die "the USB disk and the root partition are on the same disk ($DISK)."
	[ "$DISK" != "$ROOT_PART" ] || conv_die "$ROOT_PART has no parent disk (lsblk PKNAME is empty): it is not a partition of a disk."
	conv_device_mounted "$ROOT_PART" && conv_die "$ROOT_PART is mounted."
	conv_device_mounted "$USB" && conv_die "$USB is mounted."
	ROOT_NUM="${ROOT_PART##*[!0-9]}"
	[ -n "$ROOT_NUM" ] || conv_die "cannot read the partition number of $ROOT_PART."
}

open_usb() {
	conv_ask_password "Password of the USB volume (the one you chose in phase 1): "
	USB_PASSWORD="$CONV_PASSWORD"
	conv_luks_open "$USB" "$CONV_STAGING_MAPPER" --allow-discards || conv_die "the USB volume did not open (wrong password, or it is not the volume of phase 1)."
	S_STAGING_OPEN=1
	mkdir -p "$(p "$STAGING_DIR")"
	mount "$(p "/dev/mapper/$CONV_STAGING_MAPPER")" "$(p "$STAGING_DIR")"
	S_STAGING_MNT=1
	[ -f "$(p "$STAGING_DIR")/.neo-staging" ] || conv_die "the USB volume is not the staging volume of prepare-usb.sh (no .neo-staging marker)."
}

# The USB volume closed and opened again: what is read afterwards comes from the device through dm-crypt, not from the page cache.
reopen_usb() {
	umount "$(p "$STAGING_DIR")"
	S_STAGING_MNT=0
	cryptsetup close "$CONV_STAGING_MAPPER"
	S_STAGING_OPEN=0
	CONV_PASSWORD="$USB_PASSWORD"
	conv_luks_open "$USB" "$CONV_STAGING_MAPPER" --allow-discards || conv_die "the USB volume did not open again after the copy."
	S_STAGING_OPEN=1
	mount "$(p "/dev/mapper/$CONV_STAGING_MAPPER")" "$(p "$STAGING_DIR")"
	S_STAGING_MNT=1
}

# conversion.env, first part: that it is a record of phase 1 and that the root is the one it recorded (before the markers are read)
check_identity() {
	local env uuid partuuid
	env="$(p "$STAGING_DIR")/conversion.env"
	[ -f "$env" ] || conv_die "no conversion.env on the USB volume: phase 1 did not finish."
	[ "$(conv_env_get "$env" NEO_CONVERSION)" = 1 ] || conv_die "conversion.env is not a conversion record."
	uuid="$(conv_lsfield UUID "$ROOT_PART")"
	partuuid="$(conv_lsfield PARTUUID "$ROOT_PART")"
	[ -n "$uuid" ] && [ "$uuid" = "$(conv_env_get "$env" ROOT_FS_UUID)" ] ||
		conv_die "$ROOT_PART has the file system UUID '$uuid', phase 1 recorded '$(conv_env_get "$env" ROOT_FS_UUID)': this is not the NUC's root (or not the same install)."
	[ "$partuuid" = "$(conv_env_get "$env" ROOT_PARTUUID)" ] ||
		conv_die "$ROOT_PART has the partition UUID '$partuuid', phase 1 recorded '$(conv_env_get "$env" ROOT_PARTUUID)'."
}

# conversion.env, the rest: read only after the markers said that this run may go on (a stick of another build in the window must be told
# "rollback", not "run phase 1 again": review 11, m-1)
read_conversion_env() {
	local env built want
	env="$(p "$STAGING_DIR")/conversion.env"
	[ "$(conv_env_get "$env" REPO_READY)" = 1 ] || conv_die "phase 1 did not record a ready backup repository (REPO_READY): run phase 1 again."
	TARGET_GIB="$(conv_env_get "$env" TARGET_ROOT_GIB)"
	[[ "$TARGET_GIB" =~ ^[0-9]+$ ]] && [ "$TARGET_GIB" -ge 16 ] && [ "$TARGET_GIB" -le 4096 ] || conv_die "TARGET_ROOT_GIB in conversion.env is not a sensible size: $TARGET_GIB"
	LOGIN="$(conv_env_get "$env" LOGIN_USER)"
	[[ "$LOGIN" =~ ^[a-z_][a-z0-9_.-]*$ ]] || conv_die "LOGIN_USER in conversion.env is not a valid login name."
	INSTALL_DIR="$(p "$STAGING_DIR")/neo-install"
	LIST="$(p "$STAGING_DIR")/binds.list"
	LIST_UNITS="$INSTALL_DIR/state-lock/units.list"
	[ -f "$INSTALL_DIR/lib.sh" ] && [ -f "$LIST" ] && [ -f "$(p "$STAGING_DIR")/manifest.tsv" ] || conv_die "the USB volume lacks the install folder, the bind list or the manifest of phase 1."
	# the scripts of this stick against the ones phase 1 ran from: wire-root.sh must belong to the install/ folder on the USB volume (review 9, m9)
	built="$TOOLS/BUILT"
	if [ -f "$built" ]; then
		want="$(conv_env_get "$env" TOOLS_SHA256)"
		[ -n "$want" ] || conv_die "conversion.env has no TOOLS_SHA256: phase 1 was run by an older release. Run phase 1 again."
		[ "$(sed -n 's/^TOOLS_SHA256=//p' "$built" | head -n 1)" = "$want" ] ||
			conv_die "this stick was built from other scripts than the release phase 1 ran from. Build the stick again from that release (live-image.sh), or run phase 1 again from the release the stick was built from."
	fi
}

# A marker of an earlier run (review 10, N1): on the USB volume (open already) or on the root (mounted read only here and put away again). Refuses
# before anything is written, with the USB volume untouched.
refuse_when_window() {
	local usb_file root_file usb_state root_state="" where="" state opened
	usb_file="$(p "$STAGING_DIR")/$CONV_WINDOW_USB_FILE"
	usb_state="$(conv_window_state "$usb_file")"
	if [ "$usb_state" = restored ]; then
		conv_die "the USB volume carries the record of a finished rollback ($CONV_WINDOW_USB_FILE: STATE=restored). After a rollback the conversion starts again with phase 1: boot the NUC normally (neo puts the lock page's certificate back), run prepare-usb.sh --refresh (it removes this record), then convert.sh at the next visit. Nothing was changed by this run."
	fi
	# the USB volume's marker decides before the root is touched at all: a root that a stop in step 4 left unmountable must not hide it (review 11, m-1)
	if [ -z "$usb_state" ]; then
		mkdir -p "$(p "$ROOT_DIR")"
		mount -o ro "$ROOT_PART" "$(p "$ROOT_DIR")" ||
			conv_die "$ROOT_PART does not mount (read only), so this run cannot see whether an earlier one stopped inside the window. Do not go on: if an earlier visit stopped after step 3, run rollback.sh (docs/encrypted-state.md); otherwise boot the NUC normally and let it check itself (or run e2fsck -f $ROOT_PART by hand). Nothing was changed by this run."
		S_ROOT_MNT=1
		root_file="$(p "$ROOT_DIR")$CONV_WINDOW_ROOT_FILE"
		root_state="$(conv_window_state "$root_file")"
		umount_root
	fi
	[ -z "$usb_state" ] && [ -z "$root_state" ] && return 0
	[ -z "$usb_state" ] || where="the USB volume ($CONV_WINDOW_USB_FILE: STATE=$usb_state)"
	[ -z "$root_state" ] || where="${where:+$where and }the root ($CONV_WINDOW_ROOT_FILE: STATE=$root_state)"
	state="${usb_state:-$root_state}"
	opened=
	[ -z "$usb_state" ] || opened="$(conv_env_get "$usb_file" OPENED)"
	if [ "$state" = ready ] && [ "${usb_state:-ready}" = ready ] && [ "${root_state:-ready}" = ready ]; then
		conv_die "a window marker of an earlier run is on $where: that run made the new volume whole and stopped before the wiring of the root was finished. This tool will not sync or change anything now. Either finish by hand with wire-root.sh (docs/encrypted-state.md), or run rollback.sh to put the state back from the USB volume. If wire-root.sh refuses (the root's marker still says STATE=window: a stop between the two flips of step 5), run rollback.sh. Nothing was changed by this run."
	fi
	conv_die "a window marker of an earlier run is on $where${opened:+ (opened $(date -d "@$opened" 2>/dev/null || echo "at $opened"))}: that run stopped INSIDE THE WINDOW, so the state is gone from the root, or part of it, and the USB volume holds the only full copy. This run will not sync the root over it and will not replace its manifest. Run rollback.sh --root $ROOT_PART --usb $USB (add --no-state-part when no encrypted partition was made yet, or --state-part /dev/sdXM) to put the state back on the root. To convert again: after a normal boot (neo puts the lock page's certificate back) run phase 1 once more (prepare-usb.sh --refresh), then convert.sh at the next visit. Nothing was changed by this run."
}

mount_root() { # ro|rw
	mkdir -p "$(p "$ROOT_DIR")"
	mount -o "$1" "$ROOT_PART" "$(p "$ROOT_DIR")"
	S_ROOT_MNT=1
}
umount_root() {
	umount "$(p "$ROOT_DIR")"
	S_ROOT_MNT=0
}

# A bind target on its own partition (/var, /home, ...), by the root's fstab (review 3, p3).
fstab_conflicts() {
	local fstab kind target mp bad=0 entries
	fstab="$(p "$ROOT_DIR")/etc/fstab"
	[ -f "$fstab" ] || return 0
	entries="$(conv_bind_entries "$LIST")"
	while read -r mp; do
		case "$mp" in / | /boot | /boot/efi | none | swap | '') continue ;; esac
		while read -r kind target; do
			case "$target/" in
			"$mp"/* | "$mp/")
				printf '%s is below %s, which is mounted from its own device in /etc/fstab\n' "$target" "$mp"
				bad=1
				;;
			esac
		done <<<"$entries"
	done < <(awk '$1 !~ /^#/ && NF >= 3 && $3 != "swap" { print $2 }' "$fstab")
	return "$bad"
}

# A successful backup, less than CONV_BACKUP_MAX_AGE_HOURS old, of every stack and every VM: the USB volume is the only full on-site copy while the
# root is empty (review 9, C1). Reads neo's own records below <base> (common.sh, conv_backup_check). Sets EXEMPT_STACKS (what has nothing to back up).
# The clock of the stick decides what "less than 24 hours old" means (final review M4). It takes the NUC's RTC as it is, so it can be far off after a
# flat CMOS battery or a BIOS reset. It must not be earlier than phase 1 (conversion.env: CREATED, written by the NUC with its own clock), and not earlier
# than the newest backup of neo's records (conv_backup_check refuses that itself). The owner sees the clock again in the window prompt.
check_clock() {
	local now created
	now="$(conv_now)"
	created="$(conv_env_get "$(p "$STAGING_DIR")/conversion.env" CREATED)"
	conv_note "the clock of this stick says $(conv_utc "$now") (compare it with the real time: the backup check below counts from it)"
	if [[ "$created" =~ ^[0-9]+$ ]] && [ "$now" -lt "$created" ]; then
		conv_die "the clock of this stick ($(conv_utc "$now")) is earlier than phase 1 ($(conv_utc "$created")): the clock is wrong, and so would be the check of the $CONV_BACKUP_MAX_AGE_HOURS hour old backups. Set it first (date -u -s 'YYYY-MM-DD HH:MM:SS', or timedatectl set-time) and run this again. Nothing was changed."
	fi
}

check_backups() { # base: a folder that holds var/lib/neo/neo.db and etc/libvirt/qemu
	local rc=0
	# what neo's own rule said in phase 1 has nothing to back up (review 11, I2)
	conv_backup_check "$1" 0 "$(p "$STAGING_DIR")/$CONV_EXEMPT_FILE" || rc=$?
	case "$rc" in
	0) ;;
	1) conv_die "these have no successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old in neo's records:$CONV_BACKUP_MISSING
While the state is off the root the USB volume is the only full copy on site; a recent backup on the NAS is the second one. Back them up in neo (Backups), or delete what you do not need, then run phase 1 again (prepare-usb.sh --refresh) and this again. Nothing was changed." ;;
	*) conv_die "$CONV_BACKUP_ERROR. Nothing was changed." ;;
	esac
	EXEMPT_STACKS="$CONV_BACKUP_EXEMPT"
}

preflight_root() {
	local kib used_kib need_kib free_bytes disk_bytes root_start pttype problems largest avail_kib swaps
	e2fsck -fn "$ROOT_PART" >/dev/null 2>&1 || conv_die "e2fsck -fn reports errors on $ROOT_PART. Boot the NUC normally and let it check itself, or run e2fsck -f on it by hand; then start again."
	mount_root ro
	[ ! -e "$(p "$ROOT_DIR")/etc/neo/state-lock.conf" ] || conv_die "the root already has /etc/neo/state-lock.conf: it was converted before. Use rollback.sh to go back."
	[ -f "$(p "$ROOT_DIR")/etc/fstab" ] || conv_die "the root has no /etc/fstab: this is not the NUC's root."
	# shellcheck disable=SC2144
	ls "$(p "$ROOT_DIR")"/boot/vmlinuz-* >/dev/null 2>&1 || conv_die "the root has no kernel in /boot."
	problems="$(fstab_conflicts || true)"
	[ -z "$problems" ] || conv_die "a bind target is on its own partition (not supported, nothing was changed):
$problems"
	swaps="$(conv_swap_problems "$(p "$ROOT_DIR")/etc/fstab")"
	[ -z "$swaps" ] || conv_die "$swaps
Nothing was changed."
	# the root WITHOUT its state plus a margin must fit the target: the state leaves the root before the shrink (review 9, C1)
	used_kib="$(df -kP "$(p "$ROOT_DIR")" | awk 'NR == 2 { print $3 }')"
	kib="$(conv_state_kib_of "$(p "$ROOT_DIR")")"
	need_kib=$(((used_kib - kib) * 125 / 100 + 2 * 1024 * 1024))
	[ "$need_kib" -gt 0 ] || need_kib=$((2 * 1024 * 1024))
	[ "$need_kib" -le $((TARGET_GIB * 1024 * 1024)) ] || conv_die "the root uses $used_kib KiB, $kib KiB of it is state that moves to the volume; the rest with a margin ($need_kib KiB) does not fit in $TARGET_GIB GiB."
	pttype="$(conv_lsfield PTTYPE "$DISK")"
	[ "$pttype" = gpt ] || conv_die "$DISK has a '$pttype' partition table; only GPT is supported."
	root_start="$(parted_field "$ROOT_NUM" 2)"
	[[ "$root_start" =~ ^[0-9]+$ ]] || conv_die "cannot read the start of partition $ROOT_NUM from parted."
	parted -ms "$DISK" unit B print 2>/dev/null | awk -F: -v n="$ROOT_NUM" -v s="$root_start" '$1 ~ /^[0-9]+$/ && $1 != n { v = $2; sub(/B$/, "", v); if (v + 0 > s + 0) found = 1 } END { exit found ? 1 : 0 }' ||
		conv_die "$ROOT_PART is not the last partition of $DISK: there is data after it, so it cannot be shrunk and followed by a new partition."
	disk_bytes="$(lsblk -bdno SIZE "$DISK" | head -n 1 | tr -d '[:space:]')"
	free_bytes=$((disk_bytes - root_start - TARGET_GIB * 1024 * 1024 * 1024 - MARGIN_BYTES - ONE_MIB))
	[ "$free_bytes" -ge $(((kib * 1024 * 13 / 10) + CONV_SWAP_GIB * 1024 * 1024 * 1024 + 4 * 1024 * 1024 * 1024)) ] ||
		conv_die "after shrinking the root to $TARGET_GIB GiB only $free_bytes bytes are left for the encrypted volume; the state needs 1.3 x $kib KiB plus a $CONV_SWAP_GIB GiB swapfile and 4 GiB of room."
	# the final sync writes a changed file next to the old one first: the largest file must fit the free room of the USB volume (review 9, m2)
	largest="$(awk -F'\t' '$1 == "F" && $2 + 0 > m { m = $2 + 0 } END { print m + 0 }' "$(p "$STAGING_DIR")/manifest.tsv")"
	avail_kib="$(df -kP "$(p "$STAGING_DIR")" | awk 'NR == 2 { print $4 }')"
	[ $((avail_kib * 1024)) -ge "$largest" ] || conv_die "the largest file of the state is $largest bytes and the USB volume has only $((avail_kib * 1024)) bytes free: the final sync could not replace it."
	conv_say "the backup records (every stack and VM must have a successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old)"
	check_clock
	check_backups "$(p "$ROOT_DIR")"
	conv_say "the lockout check against the root (ssh keys, sshd, the lock page's certificate)"
	if ! bash "$TOOLS/wire-root.sh" --check-only --root "$(p "$ROOT_DIR")" --install-dir "$INSTALL_DIR" --login "$LOGIN"; then
		conv_die "the host would be hard to reach after the first locked boot (see above). Fix it on the running host (readable-root.sh prepare), run phase 1 again, then come back. Nothing was changed."
	fi
	umount_root
}

# the size of the state paths under a root
conv_state_kib_of() { # root dir
	local kind target total=0 kib entries
	entries="$(conv_bind_entries "$LIST")"
	while read -r kind target; do
		[ -e "$1$target" ] || continue
		kib="$(du -skx "$1$target" 2>/dev/null | awk '{ print $1 }' || true)"
		total=$((total + ${kib:-0}))
	done <<<"$entries"
	printf '%s' "$total"
}

# What step 3 removes from the root and rollback.sh must be able to put back, saved on the USB volume while the root is still whole:
#   nas-units/   the mnt-neo-* unit files and folders of /etc/systemd/system, and links.list: "<path below /etc/systemd/system> <link target>"
#   swap.info    "<path> <bytes>" of every swapfile of fstab
#   enabled-units.list  the units of units.list that had a link in some *.wants folder (what rewire.sh is about to take out of multi-user.target)
# Step 5 puts the NAS units into the volume too (their names are what the volume protects).
save_root_extras() { # root mounted
	local staging src f rel unit flag swap
	staging="$(p "$STAGING_DIR")"
	src="$(p "$ROOT_DIR")/etc/systemd/system"
	rm -rf "$staging/nas-units"
	mkdir -p "$staging/nas-units"
	: >"$staging/nas-units/links.list"
	for f in "$src"/mnt-neo-*; do
		[ -e "$f" ] || continue
		[ -L "$f" ] && continue
		cp -R -p "$f" "$staging/nas-units/"
	done
	while read -r f; do
		[ -n "$f" ] || continue
		rel="${f#"$src"/}"
		printf '%s %s\n' "$rel" "$(readlink "$f")" >>"$staging/nas-units/links.list"
	done < <(find "$src" -mindepth 2 -maxdepth 2 -type l -name 'mnt-neo-*' 2>/dev/null)
	: >"$staging/swap.info"
	while read -r swap; do
		[ -n "$swap" ] && [ -f "$(p "$ROOT_DIR")$swap" ] || continue
		printf '%s %s\n' "$swap" "$(wc -c <"$(p "$ROOT_DIR")$swap" | tr -d '[:space:]')" >>"$staging/swap.info"
	done < <(awk '{ line = $0; sub(/^#neo-state: /, "", line); n = split(line, f, /[ \t]+/); if (f[1] ~ /^\// && f[1] !~ /^\/dev\// && f[3] == "swap") print f[1] }' "$(p "$ROOT_DIR")/etc/fstab")
	: >"$staging/enabled-units.list"
	while read -r unit flag; do
		case "$unit" in '' | '#'*) continue ;; esac
		# an on-demand unit counts too when it is enabled (Debian enables virtlogd.service): rewire.sh takes it out of multi-user.target as well (E3b bug 6)
		: "$flag"
		if [ -n "$(find "$src" -mindepth 2 -maxdepth 2 -name "$unit" -path '*.wants/*' 2>/dev/null | head -n 1)" ]; then
			printf '%s\n' "$unit" >>"$staging/enabled-units.list"
		fi
	done <"$LIST_UNITS"
}

# ---- step 2 ----
step_sync() {
	local staging
	staging="$(p "$STAGING_DIR")"
	mount_root ro
	conv_say "saving the NAS units, the swapfile list and the enabled units to the USB volume"
	save_root_extras
	conv_say "final sync: the powered-off root to the USB volume (--delete)"
	conv_sync_all "$LIST" "$(p "$ROOT_DIR")" "$staging/binds" 1 1
	bash "$TOOLS/manifest.sh" build --base "$(p "$ROOT_DIR")" --list "$LIST" >"$staging/manifest.final.tsv.new"
	mv -f "$staging/manifest.final.tsv.new" "$staging/manifest.final.tsv"
	umount_root
	sync
	conv_say "closing and opening the USB volume again, then verifying it from the device (not from the cache)"
	reopen_usb
	conv_drop_caches
	if ! bash "$TOOLS/manifest.sh" verify --base "$staging/binds" --list "$LIST" --manifest "$staging/manifest.final.tsv" --diff-out "$staging/verify.diff"; then
		# a file that kept its size and time is skipped by rsync's quick check: copy the named ones again with a checksum, then look once more
		conv_say "the USB volume differs: copying the named files again with a full checksum, then verifying again"
		mount_root ro
		conv_sync_named "$staging/verify.diff" "$(p "$ROOT_DIR")" "$staging/binds" >/dev/null ||
			conv_die "the named files could not be copied again. Nothing was changed on the root."
		umount_root
		sync
		reopen_usb
		conv_drop_caches
		bash "$TOOLS/manifest.sh" verify --base "$staging/binds" --list "$LIST" --manifest "$staging/manifest.final.tsv" ||
			conv_die "the USB volume does not match the root after the sync. Nothing was changed on the root."
	fi
	rm -f "$staging/verify.diff"
}

# ---- step 3 ----
# The window: from the first deletion until the new volume is verified, the USB volume is the only full on-site copy.
step_empty() {
	local kind target entries f swap root staging msha opened rootuuid exempt=""
	staging="$(p "$STAGING_DIR")"
	[ -s "$staging/manifest.final.tsv" ] && [ -f "$staging/swap.info" ] && [ -d "$staging/nas-units" ] && [ -f "$staging/enabled-units.list" ] ||
		conv_die "the USB volume lacks what step 2 saves (manifest, swap list, NAS units): nothing was deleted."
	conv_say "the backup records again, on the copy that the USB volume holds now"
	check_clock
	check_backups "$staging/binds"
	[ -z "$EXEMPT_STACKS" ] || exempt="
Not covered by a backup because there is nothing to back up (you confirm that too):$EXEMPT_STACKS
"
	conv_confirm "$WINDOW_PHRASE" "From the moment you press Enter until step 5 has verified the new encrypted volume, the state of this NUC exists in full ONLY on the USB volume
$USB (about to be the only full copy ON SITE; the second copy is the NAS backup of every stack and VM, checked above). Step 3 empties the state folders on
the root (/var/lib/docker, /var/lib/neo, /home, /root, ...: never the folders themselves), wipes the old swapfile, removes the NAS units and trims the disk.
Do not unplug, wipe or reuse the USB disk until the converted NUC has run. If anything stops in this window, rollback.sh puts the state back from the USB volume.
The clock of this stick says $(conv_utc "$(conv_now)"). The 'less than $CONV_BACKUP_MAX_AGE_HOURS hours old' check of the backups counted from it: if it is not the real time (UTC), stop here and set it.$exempt"
	mount_root rw
	root="$(p "$ROOT_DIR")"
	[ -n "$root" ] && [ "$root" != / ] || conv_die "internal: the root mount point is empty."
	[ "$(findmnt -no SOURCE "$root" | head -n 1)" = "$ROOT_PART" ] || conv_die "internal: $root is not the root partition $ROOT_PART."
	# the window marker, on BOTH disks and synced, before the first deletion (review 10, N1): the USB volume first (it is what a run on the stick reads),
	# then the root (what a run on the booted disk reads)
	msha="$(conv_manifest_sha "$staging/manifest.final.tsv")"
	opened="$(date +%s)"
	rootuuid="$(conv_lsfield UUID "$ROOT_PART")"
	PHASE=window
	conv_window_write "$staging/$CONV_WINDOW_USB_FILE" window "$rootuuid" "$msha" "$opened"
	conv_window_write "$root$CONV_WINDOW_ROOT_FILE" window "$rootuuid" "$msha" "$opened"
	# nothing that uses the state starts on a NUC booted from this disk until the marker is gone (review 11, m-6)
	conv_holdback_write "$root" "$LIST_UNITS" "$INSTALL_DIR/state-lock/rewire.sh" || conv_die "the hold-back drop-ins could not be written to the root. Nothing was deleted yet; the markers are written: run rollback.sh (it finds the root whole)."
	conv_note "the window marker is written to the USB volume and to the root, and the $CONV_HELD installed units of units.list are held back on the root"
	entries="$(conv_bind_entries "$LIST")"
	while read -r kind target; do
		[ -e "$root$target" ] || continue
		conv_note "emptying $target"
		if [ "$kind" = dir ]; then
			find "$root$target" -mindepth 1 -xdev -delete || conv_die "could not empty $target"
		else
			: >"$root$target"
		fi
	done <<<"$entries"
	# the old swapfile (a line of fstab): zeros, then gone
	while read -r swap; do
		[ -n "$swap" ] && [ -f "$root$swap" ] || continue
		conv_note "wiping the swapfile $swap"
		shred -n 0 -z -u -- "$root$swap"
	done < <(awk '{ line = $0; sub(/^#neo-state: /, "", line); n = split(line, f, /[ \t]+/); if (f[1] ~ /^\// && f[1] !~ /^\/dev\// && f[3] == "swap") print f[1] }' "$root/etc/fstab")
	# the names of the shares: the unit files and the links to them (saved to the USB volume in step 2)
	for f in "$root"/etc/systemd/system/mnt-neo-* "$root"/etc/systemd/system/*.wants/mnt-neo-* "$root"/etc/systemd/system/*.requires/mnt-neo-*; do
		[ -e "$f" ] || [ -L "$f" ] || continue
		conv_note "removing $(basename "$f")"
		rm -rf -- "$f"
	done
	sync
	fstrim -v "$root" || conv_warn "fstrim is not supported here; deleted blocks are not discarded"
	umount_root
}

# ---- step 4 ----
# The old plaintext (review 14, I1). Deleting the state and fstrim do not erase it: the drive may give old data back after a TRIM (the NUC's SSD says
# DISC-ZERO 0, and no tool on it can prove otherwise), and a deleted name or a small file lives on in the free blocks of the root, in directory blocks
# and in copies of them in the journal. So the shrunk root is scrubbed here, in the order the review gave: the tail of the partition, e2fsck -fD
# (every directory block rewritten without its deleted entries), the journal removed, zeros over EVERY free block (dd until the disk is full),
# fstrim, the journal back, e2fsck. A stop inside it leaves a root without journal, which rollback.sh puts back.
scrub_root() { # target bytes
	local rc=0 root fill err="" dd_rc=0 tail_mib resv fs_blocks fs_bsize free_kib
	conv_say "scrubbing the shrunk root: the old plaintext must not stay in blocks that the new file system calls free (about $((TARGET_GIB * 85 / 100)) GiB of zeros, no output until it ends)"
	# 1 the 16 MiB behind the file system, inside the partition: what the old, larger file system had there. The file system must end at the target:
	# the zeros start there, and a block of the file system behind it would be overwritten (resize2fs <n>G is exact; this is the check, review 15, N9)
	fs_blocks="$(dumpe2fs -h "$ROOT_PART" 2>/dev/null | awk -F: '$1 == "Block count" { gsub(/[[:space:]]/, "", $2); print $2; exit }' || true)"
	fs_bsize="$(dumpe2fs -h "$ROOT_PART" 2>/dev/null | awk -F: '$1 == "Block size" { gsub(/[[:space:]]/, "", $2); print $2; exit }' || true)"
	[[ "$fs_blocks" =~ ^[0-9]+$ ]] && [[ "$fs_bsize" =~ ^[0-9]+$ ]] || conv_die "cannot read the block count and block size of $ROOT_PART (dumpe2fs -h). Nothing was written to the free space; the state is on the USB volume: run rollback.sh."
	[ $((fs_blocks * fs_bsize)) -le "$1" ] || conv_die "the file system on $ROOT_PART is $((fs_blocks * fs_bsize)) bytes, larger than the target $1: zeros behind the target would destroy it. Nothing was written; the state is on the USB volume: run rollback.sh."
	tail_mib=$((MARGIN_BYTES / ONE_MIB))
	dd if=/dev/zero of="$ROOT_PART" bs=1M seek=$(($1 / ONE_MIB)) count="$tail_mib" conv=notrunc,fsync status=none ||
		conv_die "could not zero the $tail_mib MiB behind the file system of $ROOT_PART. The state is on the USB volume: run rollback.sh."
	# 2 directory blocks rebuilt, then no journal
	e2fsck -f -D -p "$ROOT_PART" || rc=$?
	[ "$rc" -le 1 ] || conv_die "e2fsck -fD found errors it could not fix on $ROOT_PART (exit $rc). The state is on the USB volume: run rollback.sh."
	tune2fs -O ^has_journal "$ROOT_PART" || conv_die "tune2fs could not remove the journal of $ROOT_PART (nothing was written to the free space yet). The state is on the USB volume: run rollback.sh."
	JOURNAL_OFF=1
	! conv_has_journal "$ROOT_PART" || conv_die "$ROOT_PART still has its journal after tune2fs -O ^has_journal. Nothing was written to the free space; the state is on the USB volume: run rollback.sh."
	# 3 zeros over every free block: a file that grows until the disk is full (root may use the reserved blocks too), synced, removed
	mount_root rw
	root="$(p "$ROOT_DIR")"
	[ "$(findmnt -no SOURCE "$root" | head -n 1)" = "$ROOT_PART" ] || conv_die "internal: $root is not the root partition $ROOT_PART."
	fill="$root/$ZERO_FILL"
	rm -f -- "$fill"
	# ext4 holds back "reserved clusters" (up to 4096, 16 MiB at 4 KiB) that no write can use, not even root's: the fill ends with the disk "full" and they stay free,
	# with their old bytes. The QEMU dry run found 7 blocks of old container configs there. 0 for this mount (the setting ends with the mount) lets the fill reach every
	# free block. A kernel without the setting stops the run: a second pass (the earlier idea) is not proven, the allocator may leave the same clusters free again
	# (review 15, N4). Debian 13's kernel has the setting.
	resv="$(p "/sys/fs/ext4/$(basename "$ROOT_PART")/reserved_clusters")"
	if ! { [ -w "$resv" ] && printf '0' >"$resv" 2>/dev/null; }; then
		conv_die "the kernel does not let the reserved clusters of $ROOT_PART go to 0 ($resv), so the zero fill cannot reach every free block, and a second pass is not proven. The state is on the USB volume: run rollback.sh (then use a live system with a newer kernel, or leave the old plaintext question to the visit checklist)."
	fi
	# oflag=direct: the blocks are allocated while dd writes, so "No space left on device" is exact. Through the page cache, delayed allocation can fail at writeback
	# (the kernel logs "Data will be lost", drops those pages and leaves their blocks free with the old bytes) and sync does not report it (review 15, N2).
	err="$(LC_ALL=C dd if=/dev/zero of="$fill" bs=1M oflag=direct 2>&1 >/dev/null)" || dd_rc=$?
	case "$err" in
	*"No space left on device"*) ;;
	*)
		rm -f -- "$fill"
		conv_die "the zero fill of the free space stopped for another reason than a full disk (dd exit $dd_rc: ${err:-no message}). The state is on the USB volume: run rollback.sh."
		;;
	esac
	sync
	# the file system must be (almost) full now: free blocks that are left (reserved ones included, this is the kernel's own count) were not written
	free_kib="$(df -kP "$root" | awk 'NR == 2 { print $2 - $3 }')"
	if ! [[ "$free_kib" =~ ^[0-9]+$ ]] || [ "$free_kib" -gt "$ZERO_FILL_LEFT_KIB" ]; then
		rm -f -- "$fill"
		conv_die "after the zero fill ${free_kib:-an unknown amount of} KiB of $ROOT_PART are still free (more than $ZERO_FILL_LEFT_KIB KiB): not every free block holds zeros. The state is on the USB volume: run rollback.sh."
	fi
	conv_note "the zero fill ended with the disk full: $free_kib KiB of the root are still free (limit $ZERO_FILL_LEFT_KIB KiB)"
	rm -f -- "$fill" || conv_die "could not remove $ZERO_FILL from the root. The state is on the USB volume: run rollback.sh."
	[ ! -e "$fill" ] || conv_die "$ZERO_FILL is still on the root. The state is on the USB volume: run rollback.sh."
	sync
	fstrim -v "$root" || conv_warn "fstrim is not supported here; the zeros stay in place of the deleted blocks (that is what the scrub is for)"
	umount_root
	# 4 the journal back, and a last check of the file system
	conv_ensure_journal "$ROOT_PART" || conv_die "the journal of $ROOT_PART could not be put back (tune2fs -O has_journal). The state is on the USB volume: run rollback.sh (it puts the journal back)."
	JOURNAL_OFF=0
	# e2fsck on a root without journal clears orphan_file; with the journal back it goes back too, when phase 1 saw it (review 15, N1)
	conv_restore_orphan_file "$ROOT_PART" "$(p "$STAGING_DIR")/conversion.env" ||
		conv_warn "the orphan_file feature of $ROOT_PART could not be put back (tune2fs -O orphan_file); the root works with the classic orphan list. By hand, from the live system: tune2fs -O orphan_file $ROOT_PART, then e2fsck -f $ROOT_PART."
	rc=0
	e2fsck -f -p "$ROOT_PART" || rc=$?
	[ "$rc" -le 1 ] || conv_die "e2fsck after the scrub reports errors (exit $rc). Do not reboot the NUC; run rollback.sh."
	conv_note "the free space of the root holds zeros, the journal is back"
}

step_resize() {
	local rc=0 start new_end target_bytes end_now ksize
	target_bytes=$((TARGET_GIB * 1024 * 1024 * 1024))
	# where the root ends now: what the new partition and the shrunk root do not cover afterwards is zeroed too (zero_slack, review 15, N3)
	OLD_ROOT_END="$(parted_field "$ROOT_NUM" 3)"
	[[ "$OLD_ROOT_END" =~ ^[0-9]+$ ]] || conv_die "cannot read the end of partition $ROOT_NUM from parted. Nothing was resized."
	e2fsck -f -p "$ROOT_PART" || rc=$?
	[ "$rc" -le 1 ] || conv_die "e2fsck -f found errors it could not fix on $ROOT_PART (exit $rc). Nothing was resized. The state is on the USB volume: run rollback.sh."
	resize2fs "$ROOT_PART" "${TARGET_GIB}G" || conv_die "resize2fs failed; the partition was not changed. The state is on the USB volume: run rollback.sh."
	start="$(parted_field "$ROOT_NUM" 2)"
	new_end=$((start + target_bytes + MARGIN_BYTES - 1))
	# `parted -s` answers "No" to its own question "Shrinking a partition can cause data loss, are you sure you want to continue?" (the file system is already
	# smaller: that is what the warning is about), so the shrink needs the tty mode with one "Yes" on stdin: any other question then reads end of file
	# and is answered No. The first QEMU dry run found it (item 109, E3b bug 3).
	printf 'Yes\n' | parted ---pretend-input-tty "$DISK" unit B resizepart "$ROOT_NUM" "${new_end}B" || conv_die "parted could not shrink partition $ROOT_NUM. The state is on the USB volume: run rollback.sh."
	partprobe "$DISK" || true
	udevadm settle 2>/dev/null || true
	# parted and the kernel must both say the partition ends where it was asked to (the new partition is made behind that end)
	end_now="$(parted_field "$ROOT_NUM" 3)"
	[ "$end_now" = "$new_end" ] || conv_die "after the shrink parted says partition $ROOT_NUM ends at '$end_now', not at $new_end. Do not go on; run rollback.sh."
	ksize="$(kernel_size "$ROOT_PART" || true)"
	[ "$ksize" = $((new_end + 1 - start)) ] || conv_die "the kernel sees $ROOT_PART with ${ksize:-no} bytes, parted wrote $((new_end + 1 - start)). Reboot is NOT safe; run rollback.sh."
	rc=0
	e2fsck -f -p "$ROOT_PART" || rc=$?
	[ "$rc" -le 1 ] || conv_die "e2fsck after the shrink reports errors (exit $rc). Do not reboot the NUC; run rollback.sh."
	scrub_root "$target_bytes"
	mount_root ro
	ls "$(p "$ROOT_DIR")"/boot/vmlinuz-* >/dev/null 2>&1 || conv_die "the kernel is gone from the shrunk root. Run rollback.sh."
	[ -f "$(p "$ROOT_DIR")/etc/fstab" ] || conv_die "/etc/fstab is gone from the shrunk root. Run rollback.sh."
	umount_root
}

# ---- step 5 ----
# The recovery key in the form neo shows it (recovery.ts: key + 3 bytes of sha256("neo-recovery-key" || key), base32, 8 groups of 7).
conv_recovery_key_hex() { od -An -tx1 -N32 /dev/urandom | tr -d ' \n'; }
conv_hex_bytes() { # hex -> bytes on stdout
	local hex="$1" i
	for ((i = 0; i < ${#hex}; i += 2)); do printf '%b' "\\x${hex:i:2}"; done
}
conv_recovery_passphrase() { # hex of the 32 bytes -> the 56 characters
	local hex="$1" check
	check="$({ printf 'neo-recovery-key'; conv_hex_bytes "$hex"; } | openssl dgst -sha256 -binary | od -An -tx1 -N3 | tr -d ' \n')"
	printf '%s%s' "$hex" "$check" | awk '
		BEGIN { a = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; h = "0123456789abcdef" }
		{
			n = length($0); bits = ""
			for (i = 1; i <= n; i++) {
				v = index(h, substr($0, i, 1)) - 1
				bits = bits (v >= 8 ? "1" : "0") ((v % 8) >= 4 ? "1" : "0") ((v % 4) >= 2 ? "1" : "0") ((v % 2) >= 1 ? "1" : "0")
			}
			out = ""
			for (i = 1; i + 4 <= length(bits); i += 5) {
				c = 0
				for (j = 0; j < 5; j++) c = c * 2 + (substr(bits, i + j, 1) == "1" ? 1 : 0)
				out = out substr(a, c + 1, 1)
			}
			printf "%s", out
		}'
}
conv_recovery_dashed() { # 56 characters -> 8 groups of 7
	printf '%s' "$1" | awk '{ for (i = 1; i <= length($0); i += 7) printf "%s%s", (i > 1 ? "-" : ""), substr($0, i, 7) }'
}

# The signature on a device as the device itself says (blkid -p: a low-level probe, no cache, no udev): PROBE_RC is blkid's exit (2: nothing
# found, 0: PROBE_TYPE names it, anything else, e.g. 8 for an ambivalent result from leftover bytes: unknown).
# util-linux 2.41 (Debian 13) answers exit 0 for a partition that has no signature at all: it finds the partition's own PART_ENTRY_* tags and prints no TYPE
# (the first QEMU dry run: MUST-PROVE 137 said exit 2; E3b bug 4). So the answer is read from the tags: a TYPE or a PTTYPE inside the partition is a signature;
# exit 2 (nothing found at all) and exit 0 without either are clean; any other exit is unclear.
PROBE_RC=0
PROBE_TYPE=
PROBE_CLEAN=0
probe_signature() { # device
	local out
	PROBE_RC=0
	out="$(blkid -p -o export -- "$1" 2>/dev/null)" || PROBE_RC=$?
	PROBE_TYPE="$(printf '%s\n' "$out" | awk -F= '$1 == "TYPE" || $1 == "PTTYPE" { print $2; exit }')"
	PROBE_CLEAN=0
	if { [ "$PROBE_RC" = 0 ] || [ "$PROBE_RC" = 2 ]; } && [ -z "$PROBE_TYPE" ]; then PROBE_CLEAN=1; fi
}

# The new partition is the one that appeared at the start we asked for, whatever its number (parted gives the lowest free number, which is not
# always the highest). Refuses the root and any partition that was there before, and compares with what the kernel sees (review 9, C2).
make_partition() {
	local before new_start end rows nums count row num start pend psize kstart ksize
	end="$(parted_field "$ROOT_NUM" 3)"
	[[ "$end" =~ ^[0-9]+$ ]] || conv_die "cannot read the end of partition $ROOT_NUM from parted."
	new_start=$((((end + 1 + ONE_MIB - 1) / ONE_MIB) * ONE_MIB))
	before="$(parted_rows)"
	parted -s "$DISK" unit B mkpart neo-state "${new_start}B" 100% || conv_die "parted could not create the new partition. Run rollback.sh --no-state-part."
	partprobe "$DISK" || true
	udevadm settle 2>/dev/null || true
	rows="$(parted_rows)"
	nums=" $(printf '%s\n' "$before" | awk '{ printf "%s ", $1 }')"
	count=0
	while read -r num start pend psize; do
		[ -n "$num" ] || continue
		case "$nums" in *" $num "*) continue ;; esac
		[ "$start" = "$new_start" ] || continue
		count=$((count + 1))
		row="$num $start $pend $psize"
	done <<<"$rows"
	[ "$count" = 1 ] || conv_die "expected exactly one new partition starting at byte $new_start, found $count. Nothing was formatted."
	read -r num start pend psize <<<"$row"
	NEW_PART_START="$start"
	NEW_PART_END="$pend"
	NEW_PART="$(partdev "$DISK" "$num")"
	[ "$NEW_PART" != "$ROOT_PART" ] && [ "$num" != "$ROOT_NUM" ] || conv_die "the new partition would be the root ($ROOT_PART). Nothing was formatted."
	conv_block_device "$NEW_PART" "the new partition"
	[ "$(conv_lsfield TYPE "$NEW_PART")" = part ] && [ "$(conv_parent_disk "$NEW_PART")" = "$DISK" ] || conv_die "$NEW_PART is not a partition of $DISK. Nothing was formatted."
	[ "$(conv_lsfield PARTLABEL "$NEW_PART")" = neo-state ] || conv_die "$NEW_PART does not carry the label neo-state that parted gave the new partition (it says '$(conv_lsfield PARTLABEL "$NEW_PART")'). Nothing was formatted."
	# the kernel's range equals the row parted just wrote: only then is anything written to the device (review 13, m-H)
	kstart="$(kernel_start "$NEW_PART" || true)"
	ksize="$(kernel_size "$NEW_PART" || true)"
	[ "$kstart" = "$start" ] && [ "$ksize" = "$psize" ] ||
		conv_die "the kernel sees $NEW_PART at ${kstart:-?} with ${ksize:-?} bytes, parted wrote $start with $psize. Nothing was formatted."
	# The partition is proven new (not in the table before, at the start asked for, the label parted gave it, the kernel agrees): a signature on it comes
	# from what lay in that space before (the LUKS header of an earlier conversion that was rolled back, review 10, N3). It is named and wiped here.
	# The device itself is probed (blkid -p), not udev's database (lsblk), and only after udev has settled: right after a wipe, lsblk can still name
	# the old signature (review 11, m-3). Anything but "nothing found" (blkid exit 2) is wiped, an unclear probe too (review 12, m-C): the run stops
	# only when a second probe is still not clean.
	probe_signature "$NEW_PART"
	if [ "$PROBE_CLEAN" != 1 ]; then
		conv_warn "$NEW_PART holds an old signature from what was in this space before (an earlier conversion?; blkid -p: exit $PROBE_RC, '${PROBE_TYPE:-?}'): wiping it"
		wipefs --all -- "$NEW_PART" || true
		udevadm settle 2>/dev/null || true
		probe_signature "$NEW_PART"
	fi
	[ "$PROBE_CLEAN" = 1 ] || conv_die "$NEW_PART is not clean after wipefs --all (blkid -p: exit $PROBE_RC, '${PROBE_TYPE:-?}'). Nothing was formatted. The window is open: run rollback.sh --state-part $NEW_PART (it wipes the partition's signatures, deletes it and puts the state back from the USB volume), then look at the disk by hand ('wipefs $NEW_PART', 'blkid -p $NEW_PART') before convert.sh runs again."
	conv_say "the new partition is $NEW_PART (number $num, starts at byte $start)"
}

# The new volume closed and opened again with the password, then verified: what is read comes from the device, and the password is proven.
reopen_state() {
	local mnt
	mnt="$(p "$NEW_DIR")"
	umount "$mnt"
	S_NEW_MNT=0
	cryptsetup close "$CONV_STATE_MAPPER"
	S_NEW_OPEN=0
	CONV_PASSWORD="$USB_PASSWORD"
	conv_luks_open "$NEW_PART" "$CONV_STATE_MAPPER" --allow-discards || conv_die "the new volume does not open again with the password."
	S_NEW_OPEN=1
	mount "$(p "/dev/mapper/$CONV_STATE_MAPPER")" "$mnt"
	S_NEW_MNT=1
}

# every bind source the volume must hold: the ones the root did not have are made empty (the volume records every target of the list; a recorded
# source that is missing at the unlock means "lost" and neo would not start: review 9, I2)
make_missing_sources() { # newstate
	local kind target mode entries
	entries="$(conv_bind_entries "$LIST")"
	while read -r kind target; do
		[ ! -e "$1/binds$target" ] && [ ! -L "$1/binds$target" ] || continue
		conv_note "$target did not exist on the root: an empty source is made"
		if [ "$kind" = dir ]; then
			mode=0755
			case "$target" in /root) mode=0700 ;; /var/tmp) mode=1777 ;; esac
			mkdir -p "$1/binds$target"
			chmod "$mode" "$1/binds$target"
		else
			mkdir -p "$(dirname "$1/binds$target")"
			: >"$1/binds$target"
			chmod 0600 "$1/binds$target"
		fi
	done <<<"$entries"
}

# Bytes of the old root that no partition covers any more (review 15, N3): the new partition starts at the next MiB after the shrunk root (a gap of up to
# 1 MiB), and `mkpart ... 100%` ends at parted's aligned end, which can be before where the old root ended. Neither the scrub of the root nor the zeros
# over the new partition reach them. They are written with zeros through the disk itself, only after every partition in the table has been checked not to
# touch the range. $1 first byte, $2 last byte (inclusive), $3 what it is.
zero_range() {
	local n rows num start pend psize
	[ "$2" -ge "$1" ] || return 0
	n=$(($2 + 1 - $1))
	[ $(($1 % 512)) = 0 ] && [ $((n % 512)) = 0 ] || conv_die "the slack $3 ($1..$2) is not a whole number of sectors. The window is open: run rollback.sh --state-part $NEW_PART."
	rows="$(parted_rows)"
	while read -r num start pend psize; do
		[ -n "$num" ] || continue
		if [ "$start" -le "$2" ] && [ "$pend" -ge "$1" ]; then
			conv_die "partition $num ($start..$pend) touches the slack $3 ($1..$2): nothing was written. The window is open: run rollback.sh --state-part $NEW_PART."
		fi
	done <<<"$rows"
	conv_say "zeroing $n bytes of the old root that no partition covers ($3, bytes $1 to $2)"
	if [ $(($1 % ONE_MIB)) = 0 ] && [ $((n % ONE_MIB)) = 0 ]; then
		dd if=/dev/zero of="$DISK" bs=1M seek=$(($1 / ONE_MIB)) count=$((n / ONE_MIB)) conv=notrunc,fsync status=none ||
			conv_die "could not zero the slack $3 of $DISK. The window is open: run rollback.sh --state-part $NEW_PART."
	else
		dd if=/dev/zero of="$DISK" bs=512 seek=$(($1 / 512)) count=$((n / 512)) conv=notrunc,fsync status=none ||
			conv_die "could not zero the slack $3 of $DISK. The window is open: run rollback.sh --state-part $NEW_PART."
	fi
}
zero_slack() {
	local root_end
	[[ "$OLD_ROOT_END" =~ ^[0-9]+$ ]] && [[ "$NEW_PART_START" =~ ^[0-9]+$ ]] && [[ "$NEW_PART_END" =~ ^[0-9]+$ ]] ||
		conv_die "internal: the ends of the old root and of the new partition are not known. Nothing was formatted. The window is open: run rollback.sh --state-part $NEW_PART."
	root_end="$(parted_field "$ROOT_NUM" 3)"
	[[ "$root_end" =~ ^[0-9]+$ ]] || conv_die "cannot read the end of partition $ROOT_NUM from parted. Nothing was formatted. The window is open: run rollback.sh --state-part $NEW_PART."
	zero_range $((root_end + 1)) $((NEW_PART_START - 1)) "between the shrunk root and the new partition"
	zero_range $((NEW_PART_END + 1)) "$OLD_ROOT_END" "behind the new partition, where the old root reached"
}

# Zeros over the whole new partition (review 14, I1). It covers most of the old root, where hundreds of GB of deleted state lie, and a TRIM is no
# erasure: the NUC's SSD does not promise zeros after it (lsblk -D: DISC-ZERO 0). blkdiscard -z (BLKZEROOUT) first; where the drive or the kernel does not
# offer it, dd to the end of the device (which ends with "No space left on device" and must have written every byte). NOT blkdiscard without -z: after
# a discard, a read may return the old data. luksFormat then writes its header over the zeros.
zero_device() { # device
	local size out="" rc=0 written
	size="$(kernel_size "$1" || true)"
	[[ "$size" =~ ^[0-9]+$ ]] && [ "$size" -gt 0 ] || conv_die "cannot read the size of $1 from the kernel. Nothing was written."
	conv_say "writing zeros over all of $1 ($((size / 1024 / 1024 / 1024)) GiB; at SATA speed this takes about $((size / 1024 / 1024 / 1024 / 25 + 1)) minutes, no output until it ends)"
	if blkdiscard -z -- "$1"; then
		conv_note "$1 is zeroed (blkdiscard -z)"
		return 0
	fi
	conv_warn "blkdiscard -z is not supported on $1: writing the zeros with dd"
	out="$(LC_ALL=C dd if=/dev/zero of="$1" bs=1M oflag=direct conv=fsync 2>&1 >/dev/null)" || rc=$?
	written="$(printf '%s\n' "$out" | awk '/bytes.*copied/ { print $1; exit }')"
	case "$out" in
	*"No space left on device"*) ;;
	*) [ "$rc" -eq 0 ] || conv_die "dd stopped for another reason than the end of $1 (exit $rc: ${out:-no message}). The window is open: run rollback.sh --state-part $1." ;;
	esac
	[ "$written" = "$size" ] || conv_die "dd wrote ${written:-?} of $size bytes to $1. The window is open: run rollback.sh --state-part $1."
	conv_note "$1 is zeroed (dd)"
}

step_volume() {
	local staging newstate passphrase hex header f
	staging="$(p "$STAGING_DIR")"
	newstate="$(p "$NEW_DIR")"
	make_partition
	zero_slack
	zero_device "$NEW_PART"
	CONV_PASSWORD="$NEW_PASSWORD"
	conv_luks_format "$NEW_PART" || conv_die "luksFormat failed on $NEW_PART."
	NEW_PARTUUID="$(conv_lsfield PARTUUID "$NEW_PART")"
	[[ "$NEW_PARTUUID" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || conv_die "cannot read the partition UUID of $NEW_PART."
	# keyslot 1: the recovery key, as the 56 characters the lock page and neo-unlock send for it
	hex="$(conv_recovery_key_hex)"
	passphrase="$(conv_recovery_passphrase "$hex")"
	[ "${#passphrase}" -eq 56 ] || conv_die "the recovery key could not be made."
	printf '%s' "$CONV_PASSWORD" | cryptsetup luksAddKey --key-file=- --key-slot 1 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000 -- "$NEW_PART" <(printf '%s' "$passphrase") ||
		conv_die "the recovery key could not be added to keyslot 1."
	RECOVERY_KEY="$(conv_recovery_dashed "$passphrase")"
	printf '%s' "$passphrase" | cryptsetup open --test-passphrase --key-file=- -- "$NEW_PART" || conv_die "the recovery key does not open the new volume."
	conv_luks_open "$NEW_PART" "$CONV_STATE_MAPPER" --allow-discards || conv_die "the new volume does not open."
	S_NEW_OPEN=1
	mkfs.ext4 -q -L neo-state "$(p "/dev/mapper/$CONV_STATE_MAPPER")"
	mkdir -p "$newstate"
	mount "$(p "/dev/mapper/$CONV_STATE_MAPPER")" "$newstate"
	S_NEW_MNT=1
	conv_say "copying the bind sources from the USB volume into the new volume"
	conv_sync_all "$LIST" "$staging/binds" "$newstate/binds" 0
	sync
	conv_say "closing and opening the new volume again, then verifying it from the device (not from the cache)"
	reopen_state
	conv_drop_caches
	bash "$TOOLS/manifest.sh" verify --base "$newstate/binds" --list "$LIST" --manifest "$staging/manifest.final.tsv" ||
		conv_die "the new volume does not match the manifest. The USB volume holds the state: run rollback.sh."
	conv_say "the new volume is verified: the USB volume is the second copy again (the window marker stays until step 5 is complete)"
	make_missing_sources "$newstate"
	# the header copy on the NAS is owed: the live stick cannot reach the share, so the marker that `neo-unlock passwd` sets (and `header-backup` clears)
	# is written here, and Home asks for the copy until it exists (spec, header backup; review 14, I2). Written like the CLI does: root-owned, 0644,
	# a timestamp, and never through a link
	if [ -d "$newstate/binds/var/lib/neo" ]; then
		rm -f -- "$newstate/binds/var/lib/neo/header-backup.pending"
		( umask 022; printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" >"$newstate/binds/var/lib/neo/header-backup.pending" )
		chmod 0644 "$newstate/binds/var/lib/neo/header-backup.pending"
		conv_note "header-backup.pending is written next to neo.db: Home asks for the copy of the header on the NAS until sudo neo-unlock header-backup has made it"
	else
		conv_warn "/var/lib/neo is not a state path of this list: no header-backup.pending was written. Run  sudo neo-unlock header-backup  after the first unlock."
	fi
	# binds.created: every target of the list (the record `binds.sh up` keeps); every one has a source now
	conv_bind_entries "$LIST" | awk '{ print $2 }' >"$newstate/binds.created"
	# the recovery key, root only
	mkdir -p "$newstate/recovery"
	chmod 0700 "$newstate/recovery"
	( umask 077; printf '%s\n' "$RECOVERY_KEY" >"$newstate/recovery/recovery-key" )
	chmod 0600 "$newstate/recovery/recovery-key"
	# the swapfile of the volume (no holes: a swapfile must not be sparse)
	fallocate -l "${CONV_SWAP_GIB}G" "$newstate/swapfile"
	chmod 0600 "$newstate/swapfile"
	mkswap -q "$newstate/swapfile" >/dev/null
	# the NAS mount units carry the share names: into the volume (saved on the USB volume in step 2)
	mkdir -p "$newstate/systemd"
	for f in "$staging"/nas-units/mnt-neo-*; do
		[ -e "$f" ] || continue
		cp -R -p "$f" "$newstate/systemd/"
	done
	sync
	header="$staging/luks-header-$(date +%Y%m%d-%H%M%S).img"
	cryptsetup luksHeaderBackup "$NEW_PART" --header-backup-file "$header"
	chmod 0600 "$header"
	cryptsetup luksDump "$header" >/dev/null 2>&1 || conv_die "the LUKS header backup on the USB volume cannot be read back."
	conv_note "header backup on the USB volume: $(basename "$header")"
	# step 5 is complete: the volume is whole. The marker goes from window to ready (both disks; wire-root.sh by hand needs ready)
	flip_markers ready
}

# Both markers to a new state: the USB volume first, then the root (review 11, C1). A stop between the two leaves USB=ready and root=window, which
# wire-root.sh refuses and rollback.sh treats as the window; never root=ready with USB=window, which wire-root.sh would accept and then leave a
# window marker on the USB volume of a converted NUC.
flip_markers() { # state
	local msha opened rootuuid staging
	staging="$(p "$STAGING_DIR")"
	msha="$(conv_env_get "$staging/$CONV_WINDOW_USB_FILE" MANIFEST_SHA256)"
	opened="$(conv_env_get "$staging/$CONV_WINDOW_USB_FILE" OPENED)"
	rootuuid="$(conv_env_get "$staging/$CONV_WINDOW_USB_FILE" ROOT_FS_UUID)"
	conv_window_write "$staging/$CONV_WINDOW_USB_FILE" "$1" "$rootuuid" "$msha" "$opened"
	mount_root rw
	conv_window_write "$(p "$ROOT_DIR")$CONV_WINDOW_ROOT_FILE" "$1" "$rootuuid" "$msha" "$opened"
	umount_root
	PHASE="$1"
	conv_note "the window marker says STATE=$1 on the USB volume and on the root"
}

# ---- step 6 ----
step_wire() {
	local rc=0 envfile=()
	mount_root rw
	# the root's own neo.env is empty since step 3: the bind and LAN addresses come from the volume's copy
	[ ! -s "$(p "$NEW_DIR")/binds/etc/neo/neo.env" ] || envfile=(--env-file "$(p "$NEW_DIR")/binds/etc/neo/neo.env")
	# wire-root.sh removes both markers once the files of the wiring are in place (rc 0, and rc 4 where only the default target was left alone): the
	# USB volume's first, the root's last with its hold-back (review 11, C1)
	bash "$TOOLS/wire-root.sh" --root "$(p "$ROOT_DIR")" --install-dir "$INSTALL_DIR" --partuuid "$NEW_PARTUUID" --login "$LOGIN" --state-dir "$(p "$NEW_DIR")" --staging "$(p "$STAGING_DIR")" ${envfile[@]+"${envfile[@]}"} || rc=$?
	if [ "$rc" -eq 0 ] || [ "$rc" -eq 4 ]; then PHASE=wired; fi
	[ "$rc" -eq 0 ] || conv_die "the wiring of the root stopped (exit $rc, above). The state is in the verified new volume and on the USB volume; the default target is unchanged. Fix the cause and run wire-root.sh again, or run rollback.sh."
	umount_root
}

step_finish() {
	umount "$(p "$NEW_DIR")"
	S_NEW_MNT=0
	cryptsetup close "$CONV_STATE_MAPPER"
	S_NEW_OPEN=0
	cat >&2 <<EOF

==> The NUC is converted.

    BIOS: before the NUC runs on its own, set "power on after AC loss" (Restore on AC power loss = Power On). After a power cut the NUC
    must come back to the lock page without anyone pressing the button.

    YOUR RECOVERY KEY (write it down now; it is shown once here and kept inside the encrypted volume):

        $RECOVERY_KEY

    After the reboot: open the lock page (https://<panel name>/) or run  sudo neo-unlock  over ssh. Then, once:
        sudo neo-unlock recovery-kit --new-neo-code     (neo's recovery code, and the kit for printing)
        sudo neo-unlock header-backup                   (the NAS copy of the volume's header; Home shows an item until it exists)
    The USB volume stays as it is until you wipe it: it is the way back (rollback.sh). It holds a copy of the state under the password you chose
    and the raw LUKS header of the new volume; after a password change (neo-unlock passwd) wipe it.
EOF
}

main() {
	trap cleanup EXIT
	while [ $# -gt 0 ]; do
		case "$1" in
		--root) ROOT_PART="${2:-}"; shift 2 ;;
		--usb) USB="${2:-}"; shift 2 ;;
		--list-devices)
			conv_require_linux_root
			lsblk -o NAME,SIZE,TYPE,TRAN,FSTYPE,UUID,PARTUUID,MODEL,SERIAL,MOUNTPOINT
			conv_done
			exit 0
			;;
		*) usage ;;
		esac
	done
	[ -n "$ROOT_PART" ] && [ -n "$USB" ] || usage
	conv_require_linux_root
	require_tools
	check_devices

	conv_say "step 1: opening the USB volume and checking the NUC (nothing is changed)"
	open_usb
	check_identity
	# a marker of an earlier run that stopped inside the window: refuse before anything is asked or written (review 10, N1), and before the
	# rest of conversion.env is judged (review 11, m-1)
	refuse_when_window
	read_conversion_env
	# the new password is asked now, before anything is deleted: it must be the one of the USB volume (the one password the owner has)
	conv_ask_new_password
	[ "$CONV_PASSWORD" = "$USB_PASSWORD" ] || conv_die "the password of the NUC volume must be the same as the one of the USB volume (that is the one password the owner has); nothing was changed."
	NEW_PASSWORD="$CONV_PASSWORD"
	preflight_root
	conv_say "all checks passed"
	conv_confirm "convert $(basename "$ROOT_PART")" "Next steps change the NUC's disk $DISK. Step 2 only reads the root. Step 3 EMPTIES the state folders on the root: from then on the
USB volume $USB is the only full on-site copy until step 5 has verified the new volume (the next question names it). Then the root file system
$ROOT_PART is shrunk to $TARGET_GIB GiB and a new encrypted partition is made in the space behind it."

	conv_pause "step 2: final sync from the NUC root to the USB volume, and verify it from the device"
	step_sync
	conv_pause "step 3: empty the state on the root (the window opens)"
	step_empty
	conv_pause "step 4: shrink the root file system and its partition to $TARGET_GIB GiB, then scrub the free space of the root (zeros)"
	step_resize
	conv_pause "step 5: the encrypted partition (zeros over all of it first: the slowest step), the recovery key, the copy back from the USB volume, the verification"
	step_volume
	conv_pause "step 6: write the configuration, the units and the wiring on the root, and the default target"
	step_wire
	conv_pause "step 7: the BIOS check and the recovery key (then reboot with: reboot)"
	step_finish
	conv_done
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
