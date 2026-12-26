#!/usr/bin/env bash
# Mounts the encrypted state volume and binds its folders into place (docs/superpowers/specs/2026-11-26-state-encryption-design.md,
# 2 and 3). Installed as /usr/local/lib/neo/state-lock/binds.sh next to binds.list; run by neo-state-mount.service and
# neo-state-binds.service, and by `check` from the installer and verify.sh.
#
#   binds.sh mount    e2fsck -p on /dev/mapper/neo-state (with the note "checking" for the lock page), then mount it on /srv/neo-state
#   binds.sh unmount  unmount /srv/neo-state
#   binds.sh up       bind every entry of binds.list, swap on, share mount units to /run/systemd/system, journal flush
#   binds.sh down     the reverse: swap off, unmount the binds (last first)
#   binds.sh scrub    installer only: empty the root's copy below the bind of the sources `up` seeded from it (review N4)
#   binds.sh check    exit 0 only when every target of binds.list is a mount point
#
# `up` first makes sure every source exists (a new line in binds.list gets its source, see prepare_sources) and changes nothing
# when that fails. A target that is already a mount point is left alone, so running it again is safe. Nothing here deletes anything
# the owner could miss: `up` never deletes the root's content (it runs at every boot), and `scrub` only empties what `up` copied
# into the volume and verified, only while that target is bound.
#
# For tests, NEO_STATE_LOCK_ROOT is put in front of every absolute path this script touches, and NEO_BIND_LIST names the list.
set -euo pipefail

ROOT="${NEO_STATE_LOCK_ROOT:-}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIST="${NEO_BIND_LIST:-$HERE/binds.list}"
MAPPER="$ROOT/dev/mapper/neo-state"
STATE="$ROOT/srv/neo-state"
BINDS="$STATE/binds"
SWAPFILE="$STATE/swapfile"
SYSTEMD_SRC="$STATE/systemd"
SYSTEMD_RUN="$ROOT/run/systemd/system"
# The binds this volume was made with, one target per line (written by the conversion, appended to by `up`): what tells a bind that a
# newer release added (not listed: its source is made) from a source that was lost (listed, but gone: fail closed).
RECORD="$STATE/binds.created"
# Why the last `up` failed, for the lock page and neo-unlock (the journal is not readable by them). In tmpfs, group neo-unlock.
FAILURE="$ROOT/run/neo-unlock/binds-failed"
# Written while e2fsck runs (`mount`): "checking <epoch seconds>". The lock page keeps saying "starting" while it exists, instead of
# calling a long check a failure. In tmpfs, group neo-unlock.
CHECKING="$ROOT/run/neo-unlock/checking"
# The targets whose source `up` made from the root's content, whose copy was verified, and that `up` then bound: "<kind> <target>"
# lines, read by `scrub` (finish_up writes them). In tmpfs (root only): it means nothing after a reboot.
SEEDED="$ROOT/run/neo-state-seeded"
# Taken by `up`, so the installer's and the unit's cannot overlap (a seed that is half done must not be seen by the other).
LOCK="$STATE/binds.lock"

say() { printf 'neo-state: %s\n' "$*"; }
die() {
	printf 'neo-state: %s\n' "$*" >&2
	exit 1
}

# The list as "kind target" lines, comments and blanks dropped. Fails when the list is missing, unreadable or empty: a loop over
# nothing must never look like success. Callers read it into a variable first (`list="$(entries)"`), because a failure inside a
# process substitution does not stop a `set -e` script.
entries() {
	[ -r "$LIST" ] || die "the bind list $LIST is missing"
	local out
	out="$(grep -Ev '^[[:space:]]*(#|$)' "$LIST" || true)"
	[ -n "$out" ] || die "the bind list $LIST has no entries"
	printf '%s\n' "$out"
}

is_mounted() {
	mountpoint -q -- "$1"
}

cmd_mount() {
	[ -e "$MAPPER" ] || die "$MAPPER does not exist: the volume is not open"
	if is_mounted "$STATE"; then
		say "$STATE is already mounted"
		return 0
	fi
	mkdir -p -- "$STATE"
	# e2fsck's exit code is a bit mask: 1 errors corrected, 2 corrected and a reboot is needed (that bit only means something for a
	# mounted root file system, and this one is not mounted), 4 errors left, 8 operational error, 16 usage, 32 cancelled,
	# 128 library error. Bits 1 and 2 are fine; any other bit means the file system is not in a state to mount.
	local rc=0
	write_note "$CHECKING" "checking $(date +%s)"
	e2fsck -p "$MAPPER" || rc=$?
	rm -f -- "$CHECKING"
	if [ $((rc & ~3)) -ne 0 ]; then
		die "e2fsck -p on $MAPPER failed (exit $rc): the volume is not mounted, check it by hand"
	fi
	mount -o noatime,discard "$MAPPER" "$STATE"
	say "mounted $MAPPER on $STATE"
}

cmd_unmount() {
	if is_mounted "$STATE"; then umount "$STATE" || say "could not unmount $STATE (busy); the shutdown does it"; fi
	return 0
}

# A write into a bound file that stopped half way (install/host/set-name.sh writes neo.env in place) left the whole copy beside
# the source. It goes in before the file is bound and read; a copy beside a file that holds something else (written since, say)
# is put aside, as it may be the only whole one. Half written: empty, cut off, or with the zero bytes a power cut can leave.
# A write that fails leaves the copy and does not stop the boot.
finish_write() {
	local source="$1" copy="$1.neo-keep" size
	rm -f -- "$copy.part"
	[ -f "$copy" ] && [ -f "$source" ] || return 0
	if ! cmp -s -- "$source" "$copy"; then
		size="$(stat -c %s -- "$source")"
		if ! { [ "$size" -lt "$(stat -c %s -- "$copy")" ] && cmp -s -n "$size" "$source" "$copy"; } &&
			[ "$(tr -d '\0' <"$source" | wc -c)" -eq "$size" ]; then
			mv -f -- "$copy" "$copy.aside" && say "$source was not finished from its copy, which is now $copy.aside"
			return 0
		fi
		if ! { cat -- "$copy" >"$source" && sync "$source"; }; then
			say "could not finish the write of $source; $copy stays"
			return 0
		fi
		say "finished a write of $source that had stopped"
	fi
	rm -f -- "$copy"
}

# Makes sure every entry has a source in the volume. A release that adds a line to binds.list must not stop the next boot, so a source
# that is missing is created, inside the volume (never on the root), and said so: a folder is seeded with what the root holds for
# that path (a path that is new in this release has its content there), with the mode and owner of that folder; a file the same.
# Real errors change nothing and fail: a bad kind, a source of the wrong type, a volume without a binds folder at all (that is
# not a state volume, or an emptied one: creating every source empty would start neo on a fresh database).
prepare_sources() {
	local list="$1" kind target source dest
	[ -d "$BINDS" ] || die "$BINDS does not exist: this is not a state volume, nothing was bound"
	while read -r kind target; do
		source="$BINDS/${target#/}"
		case "$kind" in
		dir) [ ! -e "$source" ] || [ -d "$source" ] || die "source $source exists but is not a folder: nothing was bound" ;;
		file) [ ! -e "$source" ] || [ -f "$source" ] || die "source $source exists but is not a file: nothing was bound" ;;
		*) die "bad kind '$kind' in $LIST" ;;
		esac
	done <<<"$list"
	while read -r kind target; do
		if [ "$kind" = file ]; then finish_write "$BINDS/${target#/}"; fi
	done <<<"$list"
	# A source that the volume's record lists and that is gone was lost: starting neo on an empty /var/lib/neo, docker or libvirt would
	# be a fresh database next to the real data. Nothing is created or bound, and the units that need the state do not start. A volume
	# without a record cannot tell the two cases apart: it counts as lost too. A source that is not listed was added by a newer
	# release (its line is new in binds.list): it is made below and appended to the record. A record that cannot be read (an I/O error)
	# is not "not recorded": it counts as lost too.
	local lost="" rc new verified appended=0
	while read -r kind target; do
		source="$BINDS/${target#/}"
		[ ! -e "$source" ] || continue
		if [ ! -f "$RECORD" ]; then
			lost="$lost $target"
			continue
		fi
		rc=0
		recorded "$target" || rc=$?
		if [ "$rc" -ne 1 ]; then lost="$lost $target"; fi
	done <<<"$list"
	if [ -n "$lost" ]; then
		note_failure "missing source:$lost"
		die "missing source$lost (listed in $RECORD, or the volume has no record, or it cannot be read): the volume lost it, so nothing was bound and nothing that needs the state starts. Restore it from a backup; if it is meant to be empty, create it by hand under $BINDS and run the unlock again"
	fi
	while read -r kind target; do
		source="$BINDS/${target#/}"
		dest="$ROOT$target"
		[ ! -e "$source" ] || continue
		# The copy is made next to the source and moved into place when it is whole and flushed: a seed that is interrupted (the unit's
		# timeout, a power cut) leaves a ".neo-new" that the next run throws away, never a half source that would be bound as it is.
		new="$source.neo-new"
		rm -rf -- "$new"
		verified=0
		if [ "$kind" = dir ]; then
			mkdir -p -- "$new"
			if [ -d "$dest" ] && ! is_mounted "$dest"; then
				# -x: do not follow mounts below it (a parent that is new in a later release would copy its bound children)
				cp -ax -- "$dest/." "$new/" || die "could not copy $dest into $source: nothing was bound"
				chmod --reference="$dest" -- "$new" 2>/dev/null || true
				chown --reference="$dest" -- "$new" 2>/dev/null || true
				# whole copy: every name and every byte is the same (what `scrub` needs before it empties the root's copy)
				if diff -rq -- "$dest" "$new" >/dev/null 2>&1; then verified=1; fi
			fi
		else
			mkdir -p -- "$(dirname "$source")"
			if [ -f "$dest" ] && ! is_mounted "$dest"; then
				cp -p -- "$dest" "$new" || die "could not copy $dest to $source: nothing was bound"
				if cmp -s -- "$dest" "$new"; then verified=1; fi
			else
				: >"$new"
			fi
		fi
		sync -f "$new" 2>/dev/null || sync
		mv -- "$new" "$source"
		say "created the source $source for $target (it was not in the volume; what the root held there was copied into it)"
		printf '%s\n' "$target" >>"$RECORD"
		appended=1
		# noted for `scrub` (verified) or taken back (not bound) when `up` ends: finish_up
		CREATED="$CREATED$kind $target $verified"$'\n'
	done <<<"$list"
	# Every source exists now: the record lists every target (a volume that never had one gets it here).
	while read -r kind target; do
		[ -f "$RECORD" ] || : >"$RECORD"
		rc=0
		recorded "$target" || rc=$?
		if [ "$rc" -eq 1 ]; then
			printf '%s\n' "$target" >>"$RECORD"
			appended=1
		fi
	done <<<"$list"
	# The record is flushed when it grew: a lost line only appears again at the next run, but a source that is recorded and missing is
	# what fails closed, so the line must not outlive the source in the wrong direction.
	if [ "$appended" -eq 1 ]; then sync -f "$RECORD" 2>/dev/null || sync; fi
}

# Writes a one-line note where the lock page and neo-unlock can read it (group neo-unlock, 0640); best effort, never fatal.
write_note() {
	local dir
	dir="$(dirname "$1")"
	[ -d "$dir" ] || return 0
	(umask 027 && printf '%s\n' "$2" >"$1") 2>/dev/null || return 0
	chgrp neo-unlock "$1" 2>/dev/null || true
}
# Why `up` failed.
note_failure() { write_note "$FAILURE" "$1"; }

# The sources this `up` made from the root's content: "<kind> <target> <verified 0|1>" lines.
CREATED=""

# Runs when `up` ends, however it ends (review 3, p1). A source this run made from the root is noted for `scrub` only once its target
# is bound (and only when its copy was verified). One whose bind did not happen (a later `mount --bind` failed, or the seed of
# another source did) is taken back, the source and its line in the record: the services keep writing to the root's copy, and the
# next run must copy that again instead of binding the older copy over it (and `scrub` must never empty the newer one).
finish_up() {
	local status=$? kind target verified back=0
	[ -n "$CREATED" ] || return 0
	while read -r kind target verified; do
		[ -n "$target" ] || continue
		# An `up` that exits 0 bound every target by construction: a mountpoint that misreads a bind must never delete a live source
		# (review 4, m2). Only a failed `up` decides from what is mounted.
		if [ "$status" -eq 0 ] || is_mounted "$ROOT$target"; then
			if [ "$verified" = 1 ]; then
				mkdir -p -- "$(dirname "$SEEDED")"
				printf '%s %s\n' "$kind" "$target" >>"$SEEDED"
			fi
			continue
		fi
		rm -rf -- "${BINDS:?}/${target#/}" || say "could not remove the source of $target that this run made"
		{ grep -vxF -- "$target" "$RECORD" || true; } >"$RECORD.neo-new"
		mv -- "$RECORD.neo-new" "$RECORD"
		back=1
		say "took back the source of $target: it was made from the root's copy, but $target was not bound, so the root's copy is still the live one"
	done <<<"$CREATED"
	if [ "$back" -eq 1 ]; then sync -f "$RECORD" 2>/dev/null || sync; fi
	CREATED=""
}

# A note for `scrub` whose target is not bound when `up` starts is stale (the bind went away since, and the root's copy may have
# been the live one in between): it is dropped, so `scrub` never empties it (review 3, p1).
prune_seeded() {
	[ -s "$SEEDED" ] || return 0
	local kind target keep=""
	while read -r kind target; do
		[ -n "$target" ] || continue
		if is_mounted "$ROOT$target"; then
			keep="$keep$kind $target"$'\n'
		else
			say "$target is not bound: the root's copy is no longer noted to be emptied"
		fi
	done <"$SEEDED"
	printf '%s' "$keep" >"$SEEDED"
}

# 0: the target is in the record, 1: it is not, 2: the record could not be read (that is not "not recorded": see prepare_sources).
recorded() {
	local rc=0
	grep -qxF -- "$1" "$RECORD" 2>/dev/null || rc=$?
	return "$rc"
}

cmd_up() {
	is_mounted "$STATE" || die "$STATE is not mounted"
	local list kind target source dest unit
	list="$(entries)"
	# One `up` at a time: the installer's (stage 58) and the unit's can run together. The lock is held until this script exits.
	exec 9>"$LOCK"
	flock 9
	rm -f -- "$FAILURE"
	prune_seeded
	trap finish_up EXIT
	prepare_sources "$list"

	# journald may hold /var/log/journal of the root open (a persistent journal on the root, or one that a tmpfiles rule made): it must
	# let go of it before /var/log is bound, or every line after the unlock still goes to the readable root. --flush alone moves only
	# a journal in /run. After the bind it goes to the volume's /var/log/journal (below).
	if ! is_mounted "$ROOT/var/log"; then
		journalctl --relinquish-var || say "journalctl --relinquish-var failed: journald may keep a journal on the root"
	fi

	while read -r kind target; do
		source="$BINDS/${target#/}"
		dest="$ROOT$target"
		if is_mounted "$dest"; then
			say "$target is already bound"
			continue
		fi
		if [ "$kind" = dir ]; then
			mkdir -p -- "$dest"
		else
			mkdir -p -- "$(dirname "$dest")"
			[ -e "$dest" ] || : >"$dest"
		fi
		mount --bind "$source" "$dest"
		say "bound $target"
	done <<<"$list"

	if [ -e "$SWAPFILE" ]; then
		swapon "$SWAPFILE" 2>/dev/null || say "swap on $SWAPFILE was not turned on (already on?)"
	fi

	# The share mount units carry share names: they live in the volume and only ever exist in tmpfs on the root.
	# Both folders always exist: the helper's sandbox lists them as writable paths (a path missing at its start stays read-only).
	mkdir -p -- "$SYSTEMD_SRC" "$SYSTEMD_RUN"
	local automounts=()
	for unit in "$SYSTEMD_SRC"/*.mount "$SYSTEMD_SRC"/*.automount; do
		[ -e "$unit" ] || continue
		cp -- "$unit" "$SYSTEMD_RUN/"
		case "$unit" in *.automount) automounts+=("$(basename "$unit")") ;; esac
	done
	systemctl daemon-reload
	# Nothing is enabled (an enable would leave a link with the share's name on the root): the unlock starts the automounts.
	for unit in ${automounts[@]+"${automounts[@]}"}; do
		systemctl start --no-block -- "$unit" || say "$unit did not start"
	done

	# journald logged to /run while locked (Storage=auto, no /var/log/journal on the root); /var/log is now the volume's.
	systemd-tmpfiles --create --prefix=/var/log/journal || say "systemd-tmpfiles failed for /var/log/journal"
	journalctl --flush || say "journalctl --flush failed"
	rm -f -- "$FAILURE"
	say "up"
}

cmd_down() {
	local list line kind target i
	local lines=()
	if [ -e "$SWAPFILE" ]; then swapoff "$SWAPFILE" 2>/dev/null || true; fi
	list="$(entries)"
	while read -r line; do lines+=("$line"); done <<<"$list"
	for ((i = ${#lines[@]} - 1; i >= 0; i--)); do
		read -r kind target <<<"${lines[$i]}"
		if is_mounted "$ROOT$target"; then
			# journald still writes into /var/log: it lets go of it first (as `up` does before the bind), so the unmount is not busy
			if [ "$target" = /var/log ]; then
				journalctl --relinquish-var || say "journalctl --relinquish-var failed: /var/log may be busy"
			fi
			umount "$ROOT$target" || say "could not unmount $target (busy); the shutdown does it"
		fi
	done
	return 0
}

# The part of the root file system that lies below the binds, to look at it or to empty it: a non-recursive bind of / shows the
# root as it is without them. Prints the path of that view. With NEO_STATE_LOCK_ROOT (tests) the fake root is that view.
root_view() {
	if [ -n "${NEO_STATE_LOCK_ROOT:-}" ]; then
		printf '%s\n' "$ROOT"
		return 0
	fi
	local tmp
	tmp="$(mktemp -d)"
	if ! mount --bind / "$tmp"; then
		rmdir -- "$tmp" 2>/dev/null || true
		return 1
	fi
	printf '%s\n' "$tmp"
}

# 0 when <view><target> is the root's own copy of the target: neither it nor a folder above it (inside the view) is a symbolic link
# (review 3, p2). A link resolves in this mount namespace, so an absolute one can name the bound volume copy itself, or a folder on
# another file system; scrub must empty neither.
own_path() {
	local view="$1" target="$2" top dir parent
	[ ! -L "$view$target" ] || return 1
	top="$(cd -P -- "$view" && pwd -P)" || return 1
	dir="$(dirname -- "$target")"
	[ "$dir" != / ] || dir=""
	parent="$(cd -P -- "$view$dir" 2>/dev/null && pwd -P)" || return 1
	[ "$parent" = "$top$dir" ]
}

# The view scrub holds (writable, the whole root file system): released on every way out of scrub, an error included (a trap; review
# 3, p4). Idempotent. With NEO_STATE_LOCK_ROOT the view is the fake root and only the message is left.
VIEW=""
release_view() {
	[ -n "$VIEW" ] || return 0
	if [ -z "${NEO_STATE_LOCK_ROOT:-}" ]; then
		umount "$VIEW" || say "could not unmount the view of the root file system at $VIEW"
		rmdir -- "$VIEW" 2>/dev/null || true
	fi
	VIEW=""
	say "released the view of the root file system"
}

# Empties the root's copy below the bind of every target that `up` seeded from the root and verified (review N4): the plaintext that
# the volume now holds must not stay behind on the readable root, hidden under the bind. Run by the installer (stage 58), unlocked and
# interactive, never at boot. Only a bound target is touched; a file is truncated (it is the mount point), a folder is emptied (never
# removed). Then the root is trimmed, so the blocks are not readable from the disk either.
# It runs in a private mount namespace of its own (unshare), so the writable view of / is never seen by another process and goes away
# with scrub whatever happens; the trap unmounts it as well. It holds the volume's lock, as `up` does (review 3, p4).
cmd_scrub() {
	local kind target view below n=0 done_any=0
	if [ -z "${NEO_STATE_LOCK_ROOT:-}" ] && [ -z "${NEO_STATE_SCRUB_PRIVATE:-}" ] && command -v unshare >/dev/null 2>&1; then
		NEO_STATE_SCRUB_PRIVATE=1 exec unshare --mount --propagation private -- "${BASH_SOURCE[0]}" scrub
	fi
	if is_mounted "$STATE"; then
		exec 9>"$LOCK"
		flock 9
	fi
	if [ ! -s "$SEEDED" ]; then
		say "nothing to empty on the root: no new source was seeded from it"
		return 0
	fi
	trap release_view EXIT
	view="$(root_view)" || die "the root file system could not be looked at below the binds: its copies were not emptied"
	VIEW="$view"
	while read -r kind target; do
		if ! is_mounted "$ROOT$target"; then
			say "$target is not bound: the root's copy is left as it is"
			continue
		fi
		below="$view$target"
		if ! own_path "$view" "$target"; then
			say "$target on the root is a symbolic link, or lies below one (or is gone): the root's copy is left as it is, scrub never follows a link"
			continue
		fi
		if [ "$kind" = file ]; then
			: >"$below"
			say "emptied the root's copy of $target below the bind (the volume holds the verified copy)"
		else
			# -P: never follow a link (below the starting point either)
			n="$(find -P "$below" -mindepth 1 -xdev 2>/dev/null | wc -l | tr -d ' ')"
			find -P "$below" -mindepth 1 -xdev -delete || die "could not empty $below"
			# and nothing is left (not every find fails when an unlink does)
			[ -z "$(find -P "$below" -mindepth 1 -xdev -print 2>/dev/null | head -n 1)" ] || die "could not empty $below"
			say "emptied the root's copy of $target below the bind ($n entries; the volume holds the verified copy)"
		fi
		done_any=1
	done <"$SEEDED"
	release_view
	rm -f -- "$SEEDED"
	if [ "$done_any" -eq 1 ] && command -v fstrim >/dev/null 2>&1; then
		fstrim "$ROOT/" || say "fstrim of / failed: the freed blocks may still hold the old content"
	fi
}

cmd_check() {
	local list kind target bad=0
	list="$(entries)"
	while read -r kind target; do
		if ! is_mounted "$ROOT$target"; then
			printf 'neo-state: %s is not a mount point\n' "$target" >&2
			bad=1
		fi
	done <<<"$list"
	return "$bad"
}

case "${1:-}" in
mount) cmd_mount ;;
unmount) cmd_unmount ;;
up) cmd_up ;;
down) cmd_down ;;
check) cmd_check ;;
scrub) cmd_scrub ;;
*) die "usage: binds.sh mount|unmount|up|down|scrub|check" ;;
esac
