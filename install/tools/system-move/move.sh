#!/usr/bin/env bash
# shellcheck disable=SC2034
# The system move (docs/system-disk-move.md): the running Debian of this host moves to a new disk by file copy, with a fresh layout
# (ESP 1 GiB + /boot 2 GiB + a root that is plain ext4 or LUKS2, minus a wear reserve). The old disk is never written to, except for the
# run folder, the record and, at the cut-over, the hold-back marker; it stays the way back for at least 7 days.
#
#   move.sh devices
#   move.sh status
#   move.sh check    --from /dev/sdX --to /dev/nvmeXnY --encrypted|--plain [--self-test]
#   move.sh prepare  --from D --to D --encrypted|--plain [--redo]
#   move.sh copy
#   move.sh cutover
#   move.sh boot-new
#   move.sh finish   [--accept-missing NAME,NAME]
#   move.sh way-back [--confirm]
#
# The promises of install/tools/state-lock/common.sh hold for every command: only a block device the operator names, Linux and root only, no
# stray NEO_CONV_*/NEO_MOVE_* variables, a typed confirmation that names the device before anything is destroyed, and a password only in a shell
# variable of this process and on the stdin of cryptsetup (never argv, env or a file). One deliberate exception: the recovery key of an
# encrypted move waits in /run/neo-move/recovery-key (tmpfs, 0600) between `prepare` and the cut-over, because the cut-over writes it into the
# new root and nothing may write it to a disk before that.
set -euo pipefail

MOVE_HOME="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL="$(cd "$MOVE_HOME/../.." && pwd)"
TOOLS="$INSTALL/tools/state-lock"
# shellcheck source=../../preboot/lib.sh
# shellcheck source-path=SCRIPTDIR
. "$INSTALL/preboot/lib.sh"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$MOVE_HOME/lib.sh"
# shellcheck source=checks.sh
# shellcheck source-path=SCRIPTDIR
. "$MOVE_HOME/checks.sh"
# shellcheck source=copy-lib.sh
# shellcheck source-path=SCRIPTDIR
. "$MOVE_HOME/copy-lib.sh"
# shellcheck source=boot-lib.sh
# shellcheck source-path=SCRIPTDIR
. "$MOVE_HOME/boot-lib.sh"
# shellcheck source=prepare.sh
# shellcheck source-path=SCRIPTDIR
. "$MOVE_HOME/prepare.sh"
# shellcheck source=cutover.sh
# shellcheck source-path=SCRIPTDIR
. "$MOVE_HOME/cutover.sh"
# shellcheck source=after.sh
# shellcheck source-path=SCRIPTDIR
. "$MOVE_HOME/after.sh"

usage() {
	cat >&2 <<'USAGE'
usage: move.sh devices
       move.sh status
       move.sh check   --from /dev/sdX --to /dev/nvmeXnY --encrypted|--plain [--self-test]
       move.sh prepare --from /dev/sdX --to /dev/nvmeXnY --encrypted|--plain [--redo]
       move.sh copy
       move.sh cutover
       move.sh boot-new
       move.sh finish [--accept-missing NAME,NAME]
       move.sh way-back [--confirm]
USAGE
	exit 2
}

# what the EXIT trap undoes: a stopped service is started again unless the cut-over got as far as holding the old root back; the target is unmounted
MOVE_KEEP_STOPPED=0
move_on_exit() {
	conv_exit_rc "$?"
	if [ "$CONV_RC" -ne 0 ] && [ "$CONV_SERVICES_STOPPED" = 1 ] && [ "$MOVE_KEEP_STOPPED" != 1 ]; then
		conv_warn "the move did not finish: the services are started again"
		conv_restart_services || true
	fi
	# the binds of the chroot first (a failure inside the chroot work ends here, conv_die included), then the new disk below them
	move_chroot_unbind || true
	move_umount_target || true
	exit "$CONV_RC"
}

# One move.sh at a time: two would work on the same disks, and what a run releases as left over (move_release_leftovers) could be another run's. The
# lock goes when the last program of the run has ended (/run is a tmpfs).
move_take_lock() {
	mkdir -p "$(mp /run)"
	# root alone: whoever can open the file can hold the lock
	(umask 077 && : >>"$(mp /run/neo-move.lock)")
	chmod 0600 "$(mp /run/neo-move.lock)"
	exec 9>"$(mp /run/neo-move.lock)"
	flock -n 9 || conv_die "another move.sh (or a program it started) is still running on this host. Wait for it to end. Nothing was changed."
}

cmd_devices() {
	lsblk -o NAME,SIZE,TYPE,TRAN,MODEL,SERIAL,FSTYPE,PARTLABEL,MOUNTPOINT
}

# ---- status ----
# The disk that / is on, matched against the record (serial + tableId, never the /dev name alone).
move_root_disk() {
	local src
	src="$(findmnt -no SOURCE / 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
	[ -n "$src" ] || return 1
	# an opened volume sits on a partition, which sits on the disk: the inverse tree names the disk (found by the QEMU proof E1: PKNAME alone left the
	# opened volume itself, and finish refused "the disk that / is on (/dev/mapper/neo-root) is not the new disk")
	local n=0 up inv
	inv="$(move_inverse_first disk "$src")"
	case "$inv" in /dev/*)
		printf '%s' "$inv"
		return 0
		;;
	esac
	# go up until the device is a disk
	while [ "$n" -lt 4 ] && [ "$(conv_lsfield TYPE "$src")" != disk ]; do
		up="$(conv_parent_disk "$src")"
		[ "$up" != "$src" ] || break
		src="$up"
		n=$((n + 1))
	done
	printf '%s' "$src"
}

move_status_next() { # role state mode
	case "$1/$2" in
	source/preparing) printf 'move.sh copy' ;;
	source/copied) printf 'move.sh copy (again, as often as you like), or move.sh cutover' ;;
	source/superseded) printf 'move.sh boot-new (the trial boot failed or the power went), or move.sh way-back --confirm (to use this disk again)' ;;
	source/way-back) printf 'nothing; move.sh prepare --redo to try again' ;;
	target/trial) printf 'check the apps, then move.sh finish (or move.sh way-back). Until finish, a reboot returns to the old disk: BootNext was one trial boot only' ;;
	target/kept) printf 'nothing until the keep date; then Disk > Drives > Erase the old system disk' ;;
	target/erased) printf 'done' ;;
	*) printf 'unknown' ;;
	esac
}

cmd_status() {
	local rec role state mode started cut fin keep next here
	rec="$(mp "$MOVE_RECORD")"
	if [ ! -f "$rec" ]; then
		conv_say "no move started"
		conv_note "next: move.sh check --from /dev/sdX --to /dev/nvmeXnY --encrypted|--plain"
		return 0
	fi
	role="$(move_record_get "$rec" role || true)"
	state="$(move_record_get "$rec" state || true)"
	mode="$(move_record_get "$rec" mode || true)"
	started="$(move_record_get "$rec" startedAt || true)"
	cut="$(move_record_get "$rec" cutoverAt || true)"
	fin="$(move_record_get "$rec" finishedAt || true)"
	keep="$(move_record_get "$rec" keepUntil || true)"
	[ -n "$role" ] && [ -n "$state" ] || conv_die "$MOVE_RECORD cannot be read."
	if [ "$role" = source ]; then here="the old disk"; else here="the new disk"; fi
	conv_say "this system runs on $here (record: role $role, state $state, mode $mode)"
	[ -z "$started" ] || conv_note "started:   $(conv_utc $((started / 1000)))"
	[ -z "$cut" ] || conv_note "cut over:  $(conv_utc $((cut / 1000)))"
	[ -z "$fin" ] || conv_note "finished:  $(conv_utc $((fin / 1000)))"
	[ -z "$keep" ] || conv_note "the old disk stays the way back until $(conv_utc $((keep / 1000)))"
	conv_note "old disk: $(move_record_get "$rec" source.path || true) serial $(move_record_get "$rec" source.serial || true)"
	conv_note "new disk: $(move_record_get "$rec" target.path || true) serial $(move_record_get "$rec" target.serial || true)"
	next="$(move_status_next "$role" "$state")"
	# the cut-over writes the marker before the record: a cut between the two leaves this root held back while the record still says copied
	if [ "$role/$state" = source/copied ] && [ -e "$(mp "$MOVE_SUPERSEDED")" ]; then
		conv_warn "this root was already held back (the marker $MOVE_SUPERSEDED exists) but the cut-over was cut before its record was written"
		next="move.sh cutover again (this root was held back, so its services do not start; the cut-over copies the last changes and writes the records)"
	fi
	conv_say "next: $next"
	# the disk that / is on must be the one the record says this system is on
	local disk want
	disk="$(move_root_disk 2>/dev/null || true)"
	if [ -n "$disk" ]; then
		if [ "$role" = source ]; then want=source; else want=target; fi
		if ! move_disk_matches "$disk" "$rec" "$want" pre 2>/dev/null; then
			conv_warn "the disk that / is on ($disk) is not the $want disk of the record: do not go on before you know why"
		fi
	fi
}

# ---- parsing ----
MOVE_FROM=""
MOVE_TO=""
MOVE_MODE=""
MOVE_REDO=0
MOVE_SELF_TEST=0
MOVE_CONFIRM=0
MOVE_ACCEPT_MISSING=""

parse_disks() {
	while [ $# -gt 0 ]; do
		case "$1" in
		--from) MOVE_FROM="${2:-}"; shift 2 ;;
		--to) MOVE_TO="${2:-}"; shift 2 ;;
		--encrypted) MOVE_MODE=encrypted; shift ;;
		--plain) MOVE_MODE=plain; shift ;;
		--redo) MOVE_REDO=1; shift ;;
		--self-test) MOVE_SELF_TEST=1; shift ;;
		--confirm) MOVE_CONFIRM=1; shift ;;
		--accept-missing) MOVE_ACCEPT_MISSING="${2:-}"; shift 2 ;;
		*) usage ;;
		esac
	done
}

need_disks() {
	[ -n "$MOVE_FROM" ] && [ -n "$MOVE_TO" ] && [ -n "$MOVE_MODE" ] ||
		conv_die "name both disks and the mode: --from /dev/sdX --to /dev/nvmeXnY --encrypted|--plain (it never guesses a disk)."
}

main() {
	local cmd="${1:-}"
	[ -n "$cmd" ] || usage
	shift
	trap move_on_exit EXIT
	move_require_linux_root
	parse_disks "$@"
	case "$cmd" in prepare | copy | cutover | boot-new | finish | way-back) move_take_lock ;; esac
	case "$cmd" in
	devices) cmd_devices ;;
	status) cmd_status ;;
	check)
		need_disks
		[ "$MOVE_MODE" != encrypted ] || move_need_cryptsetup
		move_check "$MOVE_FROM" "$MOVE_TO" "$MOVE_MODE" check
		;;
	prepare)
		need_disks
		cmd_prepare
		;;
	copy) cmd_copy ;;
	cutover) cmd_cutover ;;
	boot-new) cmd_boot_new ;;
	finish) cmd_finish ;;
	way-back) cmd_way_back ;;
	*) usage ;;
	esac
	conv_done
}

# sourced by the tests, which call the functions directly
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
