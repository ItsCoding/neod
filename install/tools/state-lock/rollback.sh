#!/usr/bin/env bash
# Rollback of the conversion, from the live stick (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 7): puts the old single-partition
# layout back from the USB volume. With --from usb (the default) the USB volume is not written to; with --from volume it is rewritten from the
# encrypted volume first (see below), after a check that it has room, and the old manifest stays as manifest.final.prev.tsv.
#
#   rollback.sh --root /dev/sdXN --usb /dev/sdY [--state-part /dev/sdXM | --no-state-part] [--from usb|volume]
#
#   --state-part   the encrypted partition (default: the PARTUUID of the root's /etc/neo/state-lock.conf). A partition that was made and never
#                  formatted (label neo-state, no signature) is accepted too. --no-state-part: there is none (the conversion stopped before
#                  step 5): only the root is grown back. A stop inside the window of convert.sh (state gone from the root, volume not verified)
#                  is rolled back with --from usb, which is the default there.
#   --from usb     the state is copied back from the USB volume, as the visit left it. Anything neo wrote AFTER the conversion is only in the
#                  encrypted volume and is lost with this. The default only on a root that is not wired: on a wired root (it has
#                  /etc/neo/state-lock.conf) --from must be given (review 12, m-E), so that no default ever loses what neo wrote.
#   --from volume  the state is copied back from the encrypted partition (its password is asked): use it when the converted host ran for a while.
#                  Once its copy to the USB volume is verified it leaves volume-copy.done there: a later run (the partition is gone by then)
#                  knows that the USB volume holds the newer state (review 12, m-B).
#
#   1  open the USB volume, check root and devices (file system UUID and PARTUUID of conversion.env), read the window markers (see below), and with
#      --from usb verify the USB copy against its manifest from a cold cache: a damaged copy stops the rollback BEFORE the encrypted partition is
#      deleted. The state partition may lie anywhere on the disk (a numbering gap puts the new partition before the root's number): it is found by
#      position, directly behind the root
#   2  typed confirmation
#   3  (--from volume: the newer state to the USB volume first, with a new manifest that replaces the old one only after it verified)
#      wipe the signatures of the encrypted partition (wipefs: a second conversion creates a partition at the same start, and an old LUKS header there
#      would stop it, review 10, N3), delete it, grow the root partition and its file system (e2fsck, resize2fs; the journal back when a stop in the
#      scrub of convert.sh step 4 left the root without one, and the scrub's zero file removed)
#   4  copy the bind paths back (rsync --delete, -x), verified with the manifest (from the USB volume)
#   5  take the lock off the root: state-lock.conf, the units, the drop-ins, the apt hook, neo-unlock; the NAS units, the swapfile and the fstab line
#      back; the units that were enabled before are enabled again; `systemctl set-default multi-user.target`
#   6  only now the window markers go: the USB volume's says STATE=restored, the root's is removed with its hold-back, then the USB volume's is removed
#
# The markers (common.sh) decide where the state may come from (review 11, C1):
#   - STATE=window on either side (and the root not wired): the conversion stopped before step 5 made the volume whole. neo never ran on it, the USB
#     copy IS the state: only --from usb, and the marker's manifest hash must still be the one of manifest.final.tsv.
#   - STATE=ready only: the volume is whole and verified. --from volume and --from usb both work.
#   - the root is wired (it has /etc/neo/state-lock.conf) and carries no marker: the wiring finished (wire-root.sh removes the root's marker last:
#     by hand, or a power cut in step 6 between the two marker deletions), so the USB volume's marker is a leftover and neo may have run since:
#     --from volume is the one that keeps what it wrote. A root that still carries its marker was held back (common.sh): neo never ran on it.
#   - STATE=restored on the USB volume: an earlier rollback finished its copy back. Nothing is restored again (the NUC may have run since): only the
#     leftover markers are removed.
set -euo pipefail

TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
# shellcheck source-path=SCRIPTDIR
. "$TOOLS/common.sh"

ROOT_PART=
USB=
STATE_PART=
NO_STATE_PART=0
UNFORMATTED=0
FROM=usb
FROM_GIVEN=0
VOLUME_COPY_DONE=volume-copy.done
STAGING_DIR=/mnt/neo-staging
ROOT_DIR=/mnt/neo-root
NEW_DIR=/mnt/neo-newstate
S_STAGING_OPEN=0
S_STAGING_MNT=0
S_ROOT_MNT=0
S_NEW_OPEN=0
S_NEW_MNT=0
DISK=
ROOT_NUM=
LIST=
INSTALL_DIR=
USB_PASSWORD=
USB_MARKER=
ROOT_MARKER=
ROOT_OPENED=
ROOT_WIRED=0
ROOT_UNREADABLE=0
# the root is wired and carries no marker: the conversion finished, neo may have run on the volume since
FINISHED=0

p() { conv_path "$1"; }

usage() { conv_die "usage: rollback.sh --root /dev/sdXN --usb /dev/sdY [--state-part /dev/sdXM | --no-state-part] [--from usb|volume]"; }

cleanup() {
	conv_exit_rc "$?"
	set +e
	[ "$S_NEW_MNT" = 1 ] && umount "$(p "$NEW_DIR")" 2>/dev/null
	[ "$S_NEW_OPEN" = 1 ] && cryptsetup close "$CONV_STATE_MAPPER" 2>/dev/null
	[ "$S_ROOT_MNT" = 1 ] && umount "$(p "$ROOT_DIR")" 2>/dev/null
	[ "$S_STAGING_MNT" = 1 ] && umount "$(p "$STAGING_DIR")" 2>/dev/null
	[ "$S_STAGING_OPEN" = 1 ] && cryptsetup close "$CONV_STAGING_MAPPER" 2>/dev/null
	if [ "$CONV_RC" -ne 0 ]; then conv_warn "rollback.sh stopped (exit $CONV_RC). Do not wipe the USB disk. Read the message above, then run it again."; fi
	exit "$CONV_RC"
}

partdev() { case "$1" in *nvme* | *mmcblk*) printf '%sp%s' "$1" "$2" ;; *) printf '%s%s' "$1" "$2" ;; esac; }

# The USB volume closed and opened again: what is read afterwards comes from the device, not from the page cache.
reopen_usb() {
	umount "$(p "$STAGING_DIR")"
	S_STAGING_MNT=0
	cryptsetup close "$CONV_STAGING_MAPPER"
	S_STAGING_OPEN=0
	CONV_PASSWORD="$USB_PASSWORD"
	conv_luks_open "$USB" "$CONV_STAGING_MAPPER" --allow-discards || conv_die "the USB volume did not open again."
	S_STAGING_OPEN=1
	mount "$(p "/dev/mapper/$CONV_STAGING_MAPPER")" "$(p "$STAGING_DIR")"
	S_STAGING_MNT=1
}

conv_state_kib_of() { # base dir
	local kind target total=0 kib entries
	entries="$(conv_bind_entries "$LIST")"
	while read -r kind target; do
		[ -e "$1$target" ] || continue
		kib="$(du -skx "$1$target" 2>/dev/null | awk '{ print $1 }' || true)"
		total=$((total + ${kib:-0}))
	done <<<"$entries"
	printf '%s' "$total"
}

mount_root() {
	mkdir -p "$(p "$ROOT_DIR")"
	mount -o "$1" "$ROOT_PART" "$(p "$ROOT_DIR")"
	S_ROOT_MNT=1
}
umount_root() {
	umount "$(p "$ROOT_DIR")"
	S_ROOT_MNT=0
}

# The window markers of convert.sh (review 10, N1): what they say decides what may be restored from where. A marker on the USB volume names the hash of the
# manifest it was written for; a manifest that has changed since is not the one the root was emptied against.
read_markers() {
	local f msha where
	f="$(p "$STAGING_DIR")/$CONV_WINDOW_USB_FILE"
	# the USB volume's first: it decides whether a root that does not mount may be gone on with (review 11, m-1)
	USB_MARKER="$(conv_window_state "$f")"
	mkdir -p "$(p "$ROOT_DIR")"
	if mount -o ro "$ROOT_PART" "$(p "$ROOT_DIR")"; then
		S_ROOT_MNT=1
		ROOT_MARKER="$(conv_window_state "$(p "$ROOT_DIR")$CONV_WINDOW_ROOT_FILE")"
		ROOT_OPENED="$(conv_marker_get "$(p "$ROOT_DIR")$CONV_WINDOW_ROOT_FILE" OPENED)"
		[ ! -e "$(p "$ROOT_DIR")/etc/neo/state-lock.conf" ] || ROOT_WIRED=1
		umount_root
	elif [ "$USB_MARKER" = window ]; then
		# a power cut during the shrink (step 4, resize2fs) can leave the file system in a state that does not mount before e2fsck -f
		ROOT_UNREADABLE=1
		ROOT_MARKER=window
		conv_warn "$ROOT_PART does not mount (read only). The USB volume says the window was open, so a stop during the shrink (step 4) is the likely cause: the rollback runs e2fsck -f on it before it deletes anything, and stops there if e2fsck cannot repair it by itself."
	else
		conv_die "$ROOT_PART does not mount (read only), so its window marker cannot be read. Run e2fsck -f $ROOT_PART by hand (answer its questions), then run this again. Nothing was changed."
	fi
	where="USB volume: ${USB_MARKER:-none}, root: ${ROOT_MARKER:-none}"
	[ "$USB_MARKER" != restored ] || return 0
	if [ "$ROOT_WIRED" = 1 ] && [ -z "$ROOT_MARKER" ]; then
		# the wiring finished (wire-root.sh removes the root's marker last: by hand, or a power cut between the two deletions of step 6): the window
		# is long closed and neo may have run on the volume since. Whatever the USB volume's marker says is a leftover. (A root that still carries
		# its marker was held back: nothing that uses the state ran on it, whatever the wiring did.)
		FINISHED=1
		[ -z "$USB_MARKER" ] || conv_say "a window marker is left over ($where), but the root is wired (it has /etc/neo/state-lock.conf): the conversion finished, and neo may have run on the encrypted volume since"
		return 0
	fi
	[ -n "$USB_MARKER$ROOT_MARKER" ] || return 0
	if [ "$USB_MARKER" = window ] || [ "$ROOT_MARKER" = window ]; then
		# the conversion stopped before step 5 made the volume whole: neo never ran on it, and the USB copy IS the state
		[ "$FROM" = usb ] || conv_die "a window marker says STATE=window ($where): the conversion stopped before step 5 made the new volume whole, so neo never ran on it and it holds nothing newer than the USB copy. --from volume is refused; use --from usb (the default)."
		if [ -n "$USB_MARKER" ]; then
			msha="$(conv_marker_get "$f" MANIFEST_SHA256)"
			if [ -z "$msha" ]; then
				conv_warn "the USB volume's marker names no readable manifest hash (a damaged marker): the USB copy is still verified against manifest.final.tsv before anything is deleted"
			elif [ "$msha" != "$(conv_manifest_sha "$(p "$STAGING_DIR")/manifest.final.tsv")" ]; then
				conv_die "manifest.final.tsv is not the one the window marker was written for (its hash changed): the USB copy cannot be trusted against it. Nothing was changed. Do not wipe the USB disk."
			fi
		fi
		conv_say "a window marker is present ($where): restoring from the USB volume"
		return 0
	fi
	# STATE=ready only: the volume is whole and verified (step 5 finished), the root is not wired: neo never ran on it. Both sources hold the same
	# state (a manifest replaced by an earlier --from volume run that stopped is fine here: the copy is verified against it)
	conv_say "a window marker says STATE=ready ($where): the new volume is whole and verified, the root was not wired yet; restoring with --from $FROM"
}

# An earlier rollback finished its copy back (the USB volume's marker says STATE=restored) and stopped before its end: the leftover markers go, and
# nothing is restored again (the NUC may have run on the restored root since; another copy back would overwrite that). Review 11, m-4.
finish_restored() {
	local opened
	# the root's marker is removed only when it is the one of the rollback this record belongs to (the same OPENED): a root that carries the window of
	# a LATER conversion (made with another USB disk) keeps its marker and its hold-back (review 12, m-A)
	if [ -n "$ROOT_MARKER" ]; then
		opened="$(conv_marker_get "$(p "$STAGING_DIR")/$CONV_WINDOW_USB_FILE" OPENED)"
		[ -n "$opened" ] && [ "$opened" = "$ROOT_OPENED" ] ||
			conv_die "this USB disk holds the record of an earlier, finished rollback (STATE=restored, opened ${opened:-at an unknown time}), but the root's window marker (STATE=$ROOT_MARKER, opened ${ROOT_OPENED:-at an unknown time}) belongs to another conversion. Nothing was changed. Use the USB disk of that conversion (rollback.sh --usb <it>)."
	fi
	mkdir -p "$(p "$ROOT_DIR")"
	mount_root rw
	conv_window_close_root "$(p "$ROOT_DIR")"
	umount_root
	rm -f "$(p "$STAGING_DIR")/$CONV_WINDOW_USB_FILE" "$(p "$STAGING_DIR")/$VOLUME_COPY_DONE"
	sync
	conv_say "an earlier rollback finished (the USB volume's marker said STATE=restored): only its leftover markers were removed now. Nothing was restored again and nothing else was changed. Boot the NUC normally. To restore from the USB copy once more anyway (only if the NUC has NOT run since), run this again."
}

find_state_partition() {
	local uuid line name
	[ -z "$STATE_PART" ] || return 0
	[ "$NO_STATE_PART" = 0 ] || return 0
	[ "$ROOT_UNREADABLE" = 0 ] || conv_die "the root does not mount, so its /etc/neo/state-lock.conf cannot name the encrypted partition: pass --state-part /dev/sdXM (lsblk shows it: label neo-state), or --no-state-part when the conversion stopped before step 5 made it."
	mount_root ro
	if [ -f "$(p "$ROOT_DIR")/etc/neo/state-lock.conf" ]; then
		uuid="$(grep -Eo '"partUuid"[[:space:]]*:[[:space:]]*"[0-9A-Fa-f-]+"' "$(p "$ROOT_DIR")/etc/neo/state-lock.conf" | sed -E 's/.*"([0-9A-Fa-f-]+)"$/\1/' | tr 'A-F' 'a-f' || true)"
	fi
	umount_root
	[ -n "${uuid:-}" ] || conv_die "the root has no /etc/neo/state-lock.conf, so the encrypted partition is not known: pass --state-part /dev/sdXM, or --no-state-part when the conversion stopped before step 5 made the partition (lsblk shows it: label neo-state)."
	while read -r name line; do
		[ "$(printf '%s' "$line" | tr 'A-F' 'a-f')" = "$uuid" ] && STATE_PART="/dev/$name"
	done < <(lsblk -nro NAME,PARTUUID "$DISK" 2>/dev/null)
	[ -n "$STATE_PART" ] || conv_die "no partition of $DISK has the PARTUUID $uuid that the root's state-lock.conf names. Pass --state-part."
}

# "<number> <start> <end>" in bytes of every partition of the disk
parted_rows() {
	parted -ms "$DISK" unit B print 2>/dev/null | awk -F: '$1 ~ /^[0-9]+$/ { s = $2; e = $3; sub(/B$/, "", s); sub(/B$/, "", e); print $1, s, e }'
}

# By position, not by number (review 10, N2): the state partition starts behind the end of the root, and nothing but the root and the state partition
# lies from the root's start to the end of the disk, so that the root can grow over the freed space (resizepart 100%). With no state partition
# (--no-state-part) nothing may lie behind the root at all.
check_layout() {
	local rows num s e root_start="" root_end="" state_start="" state_num="" other=""
	rows="$(parted_rows)"
	[ -n "$rows" ] || conv_die "parted does not print the partition table of $DISK."
	[ -z "$STATE_PART" ] || state_num="${STATE_PART##*[!0-9]}"
	while read -r num s e; do
		[ -n "$num" ] || continue
		if [ "$num" = "$ROOT_NUM" ]; then
			root_start="$s"
			root_end="$e"
		elif [ -n "$state_num" ] && [ "$num" = "$state_num" ]; then
			state_start="$s"
		fi
	done <<<"$rows"
	[ -n "$root_start" ] || conv_die "partition $ROOT_NUM of $DISK is not in parted's table."
	while read -r num s e; do
		[ -n "$num" ] && [ "$num" != "$ROOT_NUM" ] && [ "$num" != "$state_num" ] || continue
		[ "$s" -gt "$root_start" ] && other="$other $(partdev "$DISK" "$num")"
	done <<<"$rows"
	if [ -n "$state_num" ]; then
		[ -n "$state_start" ] || conv_die "partition $state_num of $DISK is not in parted's table."
		[ "$state_start" -gt "$root_end" ] || conv_die "$STATE_PART is not behind the root partition (it starts at byte $state_start, the root ends at byte $root_end): only a partition behind the root can be deleted and given to the root."
		[ -z "$other" ] || conv_die "there are other partitions behind the root besides $STATE_PART:$other. The root can only grow over a partition that is the last one."
	else
		[ -z "$other" ] || conv_die "there is a partition behind the root:$other. --no-state-part is for a conversion that stopped before step 5 made one; pass --state-part with the partition labelled neo-state."
	fi
}

# True while a window marker says STATE=window (convert.sh stopped before step 5 made the volume whole) and the conversion is not finished.
window_open() {
	[ "$FINISHED" = 0 ] || return 1
	[ "$USB_MARKER" = window ] || [ "$ROOT_MARKER" = window ]
}

check_state_partition() {
	[ "$NO_STATE_PART" = 1 ] && return 0
	conv_block_device "$STATE_PART" "--state-part"
	[ "$(conv_lsfield TYPE "$STATE_PART")" = part ] || conv_die "--state-part must be a partition."
	[ "$(conv_parent_disk "$STATE_PART")" = "$DISK" ] || conv_die "$STATE_PART is not on the same disk as $ROOT_PART."
	[ "$STATE_PART" != "$ROOT_PART" ] || conv_die "--state-part is the root partition."
	conv_device_mounted "$STATE_PART" && conv_die "$STATE_PART is mounted."
	if ! conv_is_luks "$STATE_PART"; then
		# a partition that convert.sh made and never formatted: it holds nothing (review 9, m5); anything else is not neo's.
		# While a marker says STATE=window the volume was never verified, so what the partition holds is on the USB volume too: the label neo-state is
		# the proof then, whatever signature a failed wipe left on it (final review M6: convert.sh names this rollback after a failed wipefs).
		if [ "$(conv_lsfield PARTLABEL "$STATE_PART")" = neo-state ] && { [ -z "$(conv_lsfield FSTYPE "$STATE_PART")" ] || window_open; }; then
			:
		else
			conv_die "$STATE_PART is not a LUKS volume and not an empty partition labelled neo-state; it is not the one neo made. Nothing was changed."
		fi
		UNFORMATTED=1
		[ "$FROM" != volume ] || conv_die "--from volume needs the encrypted volume, and $STATE_PART was never formatted. Use --from usb."
	fi
	return 0
}

step_remove_partition() {
	local n
	n="${STATE_PART##*[!0-9]}"
	# the signatures first: the partition the next conversion makes starts at the same byte, and an old LUKS header there would stop it (review 10, N3).
	# A volume header backup stays on the USB volume (luks-header-*.img)
	wipefs --all -- "$STATE_PART" || conv_die "wipefs could not clear the signatures of $STATE_PART. The partition was not deleted."
	parted -s "$DISK" rm "$n" || conv_die "parted could not delete partition $n."
	partprobe "$DISK" || true
	udevadm settle 2>/dev/null || true
}

step_grow() {
	local rc=0
	parted -s "$DISK" resizepart "$ROOT_NUM" 100% || conv_die "parted could not grow partition $ROOT_NUM."
	partprobe "$DISK" || true
	udevadm settle 2>/dev/null || true
	e2fsck -f -p "$ROOT_PART" || rc=$?
	[ "$rc" -le 1 ] || conv_die "e2fsck found errors on $ROOT_PART that it does not repair by itself (exit $rc). Run e2fsck -f $ROOT_PART by hand (answer its questions), then rollback.sh again with --no-state-part (the state partition is deleted already). The USB volume is unchanged."
	resize2fs "$ROOT_PART" || conv_die "resize2fs could not grow $ROOT_PART."
	# a stop inside the scrub of convert.sh step 4 leaves the root without its journal (review 14, I1): back now, while the file system is not mounted
	conv_has_journal "$ROOT_PART" || conv_say "the root has no journal (convert.sh removes it during the scrub of step 4): putting it back"
	conv_ensure_journal "$ROOT_PART" || conv_warn "the journal of $ROOT_PART could not be put back (tune2fs -O has_journal). The root works without it. A journal can only be added to a file system that is not mounted, so do it later from the live stick: tune2fs -O has_journal $ROOT_PART, then e2fsck -f $ROOT_PART."
	# the e2fsck above, on a root without journal, clears ext4's orphan_file; phase 1 recorded it, so it goes back with the journal (review 15, N1)
	if [ -f "$(p "$STAGING_DIR")/conversion.env" ] && [ "$(conv_env_get "$(p "$STAGING_DIR")/conversion.env" ROOT_ORPHAN_FILE)" = 1 ]; then
		conv_restore_orphan_file "$ROOT_PART" "$(p "$STAGING_DIR")/conversion.env" ||
			conv_warn "the orphan_file feature of $ROOT_PART could not be put back (tune2fs -O orphan_file). The root works with the classic orphan list; by hand from the live stick: tune2fs -O orphan_file $ROOT_PART, then e2fsck -f $ROOT_PART."
		rc=0
		e2fsck -f -p "$ROOT_PART" || rc=$?
		[ "$rc" -le 1 ] || conv_die "e2fsck found errors on $ROOT_PART after the journal and orphan_file were put back (exit $rc). Run e2fsck -f $ROOT_PART by hand (answer its questions); the state is restored from the USB volume."
	fi
}

# A root that did not mount in step 1 (a stop during the shrink): e2fsck -f before anything is deleted (review 11, m-1)
step_repair_root() {
	local rc=0
	conv_say "checking and repairing $ROOT_PART first (e2fsck -f): it did not mount"
	e2fsck -f -p "$ROOT_PART" || rc=$?
	[ "$rc" -le 1 ] || conv_die "e2fsck cannot repair $ROOT_PART by itself (exit $rc). Run e2fsck -f $ROOT_PART by hand (answer its questions), then run this again. Nothing was deleted; the USB volume is unchanged."
	mkdir -p "$(p "$ROOT_DIR")"
	mount -o ro "$ROOT_PART" "$(p "$ROOT_DIR")" || conv_die "$ROOT_PART still does not mount after e2fsck. Run e2fsck -f $ROOT_PART by hand, then run this again. Nothing was deleted."
	S_ROOT_MNT=1
	umount_root
}

step_copy_back() {
	local staging root src
	staging="$(p "$STAGING_DIR")"
	root="$(p "$ROOT_DIR")"
	mount_root rw
	# the zero file of the scrub (convert.sh step 4), when a stop left it: it can fill the disk
	rm -f -- "$root/.neo-zero-fill"
	src="$staging/binds"
	conv_say "copying the state back from the USB volume to the root (rsync --delete, the folders themselves stay)"
	conv_sync_all "$LIST" "$src" "$root" 1
	conv_drop_caches
	bash "$TOOLS/manifest.sh" verify --base "$root" --list "$LIST" --manifest "$staging/manifest.final.tsv" ||
		conv_die "the root does not match the manifest after the copy back. The USB volume is unchanged: run rollback.sh again."
}

# the NAS units, the swapfile and the fstab line back
step_restore_extras() {
	local staging root f rel target path bytes
	staging="$(p "$STAGING_DIR")"
	root="$(p "$ROOT_DIR")"
	if [ -d "$staging/nas-units" ]; then
		for f in "$staging"/nas-units/mnt-neo-*; do
			[ -e "$f" ] || continue
			cp -R -p "$f" "$root/etc/systemd/system/"
		done
		while read -r rel target; do
			[ -n "$rel" ] || continue
			case "$rel" in /* | *..*) conv_die "links.list holds an unsafe path: $rel" ;; esac
			mkdir -p "$(dirname "$root/etc/systemd/system/$rel")"
			ln -sfn "$target" "$root/etc/systemd/system/$rel"
		done <"$staging/nas-units/links.list"
	fi
	if [ -s "$staging/swap.info" ]; then
		while read -r path bytes; do
			[ -n "$path" ] || continue
			[ ! -e "$root$path" ] || continue
			fallocate -l "$bytes" "$root$path"
			chmod 0600 "$root$path"
			mkswap -q "$root$path" >/dev/null
			conv_note "the swapfile $path is back ($bytes bytes)"
		done <"$staging/swap.info"
	fi
	if grep -q '^#neo-state: ' "$root/etc/fstab"; then
		sed 's/^#neo-state: //' "$root/etc/fstab" >"$root/etc/fstab.neo-new"
		cp -p "$root/etc/fstab" "$root/etc/fstab.neo-orig"
		mv -f "$root/etc/fstab.neo-new" "$root/etc/fstab"
		rm -f "$root/etc/fstab.neo-orig"
	fi
}

# the lock off the root: files first, then the enable/disable state through the root's own systemctl
step_unlock_root() {
	local root unit dir
	root="$(p "$ROOT_DIR")"
	mount --bind /dev "$root/dev"
	mount -t proc proc "$root/proc"
	for unit in neo-unlock-open.socket neo-unlock-web.service neo-dns-locked-lan.service neo-dns-locked-ts.service; do
		chroot "$root" systemctl disable --quiet "$unit" 2>/dev/null || true
	done
	chroot "$root" systemctl set-default multi-user.target
	rm -f "$root/etc/neo/state-lock.conf" "$root/etc/apt/apt.conf.d/53neo-state-lock" "$root/usr/local/sbin/neo-unlock"
	rm -rf "$root/usr/local/lib/neo/state-lock" "$root/etc/systemd/system/neo-unlocked.target.wants" "$root/etc/systemd/system/neo-unlocked.target.requires"
	for unit in $NEO_STATE_LOCK_UNITS; do rm -f "$root/etc/systemd/system/$unit"; done
	rm -rf "$root/etc/systemd/system/neo-unlock-web.service.d" "$root/etc/neo/unlock-tls" "$root/etc/neo/unlock-dns"
	# the LLMNR switches of the lock (E3b review 14, m7)
	# (the names are lib.sh's; a lib.sh of an older release on the USB volume does not have them yet)
	rm -f "$root${NEO_RESOLVED_DROPIN:-/etc/systemd/resolved.conf.d/50-neo-no-llmnr.conf}" "$root${NEO_NM_DROPIN:-/etc/NetworkManager/conf.d/50-neo-no-llmnr.conf}"
	# the mount point of the volume (an empty folder the conversion made on the root)
	rmdir "$root/srv/neo-state" 2>/dev/null || true
	for dir in "$root"/etc/systemd/system/*.d; do
		[ -d "$dir" ] || continue
		rm -f "$dir/50-neo-state.conf" "$dir/51-neo-dns-handover.conf" "$dir/60-neo-state-paths.conf" "$dir/61-neo-unlock-dns.conf"
		rmdir "$dir" 2>/dev/null || true
	done
	# the units that were enabled before the conversion: enabled again (not the ones that were off)
	if [ -s "$(p "$STAGING_DIR")/enabled-units.list" ]; then
		while read -r unit; do
			[ -n "$unit" ] || continue
			chroot "$root" systemctl enable --quiet "$unit" 2>/dev/null || conv_warn "$unit could not be enabled again; run the installer after the boot"
		done <"$(p "$STAGING_DIR")/enabled-units.list"
	fi
	umount "$root/proc" || true
	umount "$root/dev" || true
}

main() {
	trap cleanup EXIT
	while [ $# -gt 0 ]; do
		case "$1" in
		--root) ROOT_PART="${2:-}"; shift 2 ;;
		--usb) USB="${2:-}"; shift 2 ;;
		--state-part) STATE_PART="${2:-}"; shift 2 ;;
		--no-state-part) NO_STATE_PART=1; shift ;;
		--from) FROM="${2:-}"; FROM_GIVEN=1; shift 2 ;;
		*) usage ;;
		esac
	done
	[ -n "$ROOT_PART" ] && [ -n "$USB" ] || usage
	case "$FROM" in usb | volume) ;; *) usage ;; esac
	[ -z "$STATE_PART" ] || [ "$NO_STATE_PART" = 0 ] || conv_die "--state-part and --no-state-part exclude each other."
	conv_require_linux_root
	for f in cryptsetup parted resize2fs e2fsck tune2fs rsync lsblk findmnt partprobe chroot mount umount; do
		command -v "$f" >/dev/null 2>&1 || conv_die "the tool $f is missing on this live system."
	done
	conv_block_device "$ROOT_PART" "--root"
	[ "$(conv_lsfield TYPE "$ROOT_PART")" = part ] || conv_die "--root must be a partition."
	conv_block_device "$USB" "--usb"
	[ "$(conv_lsfield TYPE "$USB")" = disk ] || conv_die "--usb must be the whole USB disk."
	[ "$(conv_lsfield TRAN "$USB")" = usb ] || conv_die "$USB is not on the USB bus."
	DISK="$(conv_parent_disk "$ROOT_PART")"
	[ "$DISK" != "$USB" ] && [ "$DISK" != "$ROOT_PART" ] || conv_die "the USB disk and the root partition must be on different disks."
	conv_device_mounted "$ROOT_PART" && conv_die "$ROOT_PART is mounted."
	conv_device_mounted "$USB" && conv_die "$USB is mounted."
	ROOT_NUM="${ROOT_PART##*[!0-9]}"

	conv_ask_password "Password of the USB volume: "
	USB_PASSWORD="$CONV_PASSWORD"
	conv_luks_open "$USB" "$CONV_STAGING_MAPPER" --allow-discards || conv_die "the USB volume did not open."
	S_STAGING_OPEN=1
	mkdir -p "$(p "$STAGING_DIR")"
	mount "$(p "/dev/mapper/$CONV_STAGING_MAPPER")" "$(p "$STAGING_DIR")"
	S_STAGING_MNT=1
	local env uuid
	env="$(p "$STAGING_DIR")/conversion.env"
	[ -f "$(p "$STAGING_DIR")/.neo-staging" ] && [ -f "$env" ] || conv_die "the USB volume is not the staging volume of phase 1."
	uuid="$(conv_lsfield UUID "$ROOT_PART")"
	[ -n "$uuid" ] && [ "$uuid" = "$(conv_env_get "$env" ROOT_FS_UUID)" ] || conv_die "$ROOT_PART has another file system UUID than the root phase 1 recorded: not the NUC's root. Nothing was changed."
	[ "$(conv_lsfield PARTUUID "$ROOT_PART")" = "$(conv_env_get "$env" ROOT_PARTUUID)" ] || conv_die "$ROOT_PART has another partition UUID than the root phase 1 recorded: not the NUC's root. Nothing was changed."
	LIST="$(p "$STAGING_DIR")/binds.list"
	INSTALL_DIR="$(p "$STAGING_DIR")/neo-install"
	[ -f "$LIST" ] && [ -s "$(p "$STAGING_DIR")/manifest.final.tsv" ] || conv_die "the USB volume has no final manifest: the visit did not get as far as step 2, so there is nothing to roll back from the USB (the root still holds its data)."
	# shellcheck disable=SC1091
	. "$INSTALL_DIR/lib.sh"
	read_markers
	if [ "$USB_MARKER" = restored ]; then
		finish_restored
		conv_done
		return 0
	fi
	# a wired root: no default may decide whether what neo wrote since the conversion is kept (review 12, m-E)
	[ "$ROOT_WIRED" = 0 ] || [ "$FROM_GIVEN" = 1 ] ||
		conv_die "the root is wired (it has /etc/neo/state-lock.conf): neo may have run on the encrypted volume since the conversion. Say where the state comes from: --from volume keeps what neo wrote since (the encrypted volume's password is asked), --from usb puts back the copy of the conversion day (anything newer is lost; the only choice while a window marker says STATE=window). Nothing was changed."
	local stale=""
	find_state_partition
	check_state_partition
	if [ "$FINISHED" = 1 ] && [ "$FROM" = usb ]; then
		# the note counts only when the encrypted partition is gone: while it still exists an earlier --from volume run did not get as far as deleting it,
		# and what neo wrote since is on the volume, not on the USB (review 13, m-F)
		if [ -z "$STATE_PART" ] && [ -e "$(p "$STAGING_DIR")/$VOLUME_COPY_DONE" ]; then
			conv_say "the USB volume holds the state an earlier rollback.sh --from volume copied from the encrypted volume ($VOLUME_COPY_DONE): --from usb restores that newer state"
		else
			[ ! -e "$(p "$STAGING_DIR")/$VOLUME_COPY_DONE" ] || conv_warn "an earlier rollback.sh --from volume did not finish ($VOLUME_COPY_DONE is on the USB volume) but the encrypted partition still exists: run it again with --from volume to keep what neo wrote since"
			conv_warn "--from usb puts back the state of the conversion day: everything neo wrote since (stacks, VM disks, its database) is LOST. Use --from volume to keep it."
			stale="
  - THE ROOT WAS WIRED: the conversion finished and neo may have run since. --from usb loses all of that; --from volume keeps it."
		fi
	fi
	check_layout

	if [ "$FROM" = usb ]; then
		# the USB copy is what the root is restored from: it must still be whole before anything is deleted (review 9, I3)
		conv_say "verifying the USB copy against its manifest, from the device (nothing is changed yet)"
		reopen_usb
		conv_drop_caches
		bash "$TOOLS/manifest.sh" verify --base "$(p "$STAGING_DIR")/binds" --list "$LIST" --manifest "$(p "$STAGING_DIR")/manifest.final.tsv" ||
			conv_die "the USB copy does not match its manifest (above): it was changed or damaged. NOTHING was changed on the disk. Do not wipe the USB disk and do not go on without looking at it."
	fi
	if [ "$FROM" = volume ]; then
		[ "$NO_STATE_PART" = 0 ] || conv_die "--from volume needs the encrypted partition."
		[ "$UNFORMATTED" = 0 ] || conv_die "--from volume needs the encrypted volume."
		conv_luks_open "$STATE_PART" "$CONV_STATE_MAPPER" --allow-discards || conv_die "the encrypted volume did not open with the same password."
		S_NEW_OPEN=1
		mkdir -p "$(p "$NEW_DIR")"
		mount "$(p "/dev/mapper/$CONV_STATE_MAPPER")" "$(p "$NEW_DIR")"
		S_NEW_MNT=1
	fi

	conv_confirm "rollback $(basename "$ROOT_PART")" "This puts the old single-partition layout back on $DISK:
  - the encrypted partition ${STATE_PART:-(none)} is DELETED, then $ROOT_PART grows to the end of the disk
  - the state folders on the root are replaced by the copy on the USB volume
  - the lock is taken off the root; the NUC boots as before the conversion$stale
Anything neo wrote after the conversion is lost unless you chose --from volume (now: --from $FROM)."
	[ "$ROOT_UNREADABLE" = 0 ] || step_repair_root
	if [ "$FROM" = volume ]; then
		# the partition is about to go and the root has no room for its content before it does: the newer state goes to the USB volume
		# first (it becomes the rollback copy). It needs the room, the new manifest replaces the old one only after it verified, and until
		# then the encrypted volume is untouched: a failure here is repeated with the same command
		local need_kib avail_kib newm staging
		staging="$(p "$STAGING_DIR")"
		need_kib="$(conv_state_kib_of "$(p "$NEW_DIR")/binds")"
		avail_kib="$(df -kP "$staging" | awk 'NR == 2 { print $4 }')"
		[ "$avail_kib" -ge $((need_kib / 10)) ] || conv_die "the USB volume has $avail_kib KiB free; copying the newer state over the old copy may need up to a tenth of its $need_kib KiB for changed files. Nothing was changed."
		conv_say "copying the newer state from the encrypted volume to the USB volume (--delete)"
		newm="$staging/manifest.final.tsv.volume"
		bash "$TOOLS/manifest.sh" build --base "$(p "$NEW_DIR")/binds" --list "$LIST" >"$newm"
		conv_sync_all "$LIST" "$(p "$NEW_DIR")/binds" "$staging/binds" 1 ||
			conv_die "the copy to the USB volume failed. The encrypted volume is untouched and the USB copy is now a mix: run this again with --from volume."
		sync
		reopen_usb
		conv_drop_caches
		bash "$TOOLS/manifest.sh" verify --base "$staging/binds" --list "$LIST" --manifest "$newm" ||
			conv_die "the USB volume does not match the encrypted volume after the copy. The encrypted volume is untouched and the USB copy is now a mix: run this again with --from volume (not --from usb)."
		cp -p "$staging/manifest.final.tsv" "$staging/manifest.final.prev.tsv"
		mv -f "$newm" "$staging/manifest.final.tsv"
		# a run cut after the partition is gone can only go on with --from usb: this note tells it that the USB volume holds the newer state now
		# (review 12, m-B)
		printf 'COPIED=%s\nSTATE_PART=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$STATE_PART" >"$staging/$VOLUME_COPY_DONE"
		sync
	fi
	[ "$S_NEW_MNT" = 0 ] || { umount "$(p "$NEW_DIR")"; S_NEW_MNT=0; }
	[ "$S_NEW_OPEN" = 0 ] || { cryptsetup close "$CONV_STATE_MAPPER"; S_NEW_OPEN=0; }
	conv_say "deleting the encrypted partition and growing the root"
	[ -z "$STATE_PART" ] || step_remove_partition
	step_grow
	step_copy_back
	step_restore_extras
	step_unlock_root
	# the root holds its state again, verified by step_copy_back. The markers go in an order whose every leftover is safe (review 11, m-4): the USB
	# volume's says STATE=restored first (a later run sees that the copy back is done, and restores nothing again), then the root's goes with its
	# hold-back (until then nothing that uses the state starts on the root), then the USB volume's
	local usbm
	usbm="$(p "$STAGING_DIR")/$CONV_WINDOW_USB_FILE"
	if [ -e "$usbm" ] || [ -L "$usbm" ]; then
		conv_window_write "$usbm" restored "$(conv_marker_get "$usbm" ROOT_FS_UUID)" "$(conv_manifest_sha "$(p "$STAGING_DIR")/manifest.final.tsv")" "$(conv_marker_get "$usbm" OPENED)"
	fi
	conv_window_close_root "$(p "$ROOT_DIR")"
	umount_root
	rm -f "$usbm" "$(p "$STAGING_DIR")/$VOLUME_COPY_DONE"
	sync
	conv_say "rolled back. Boot the NUC normally (remove the stick). Keep the USB disk until the NUC has run normally for a while; then wipe it. To convert again: neo puts the lock page's certificate back after a normal boot; run phase 1 once more (prepare-usb.sh --refresh) from the booted host, then convert.sh at the next visit."
	conv_done
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
