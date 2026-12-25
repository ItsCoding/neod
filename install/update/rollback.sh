#!/usr/bin/env bash
# shellcheck disable=SC2034  # the UPDATE_* variables are read by lib.sh
# neo rollback: points /opt/neo/current back at an installed release and restarts neo, as root, in the transient systemd unit
# `neo-update` (started by `neo.update.rollback` of neo-helper). Arguments: <run id> <release> <with-db|no-db>.
#
# With `with-db` the database copy made before the update (/var/lib/neo/backups/pre-update-<release>.db) replaces neo.db while neo
# is stopped (the -wal and -shm files of the newer release are removed first, they would be replayed onto the old file). That is
# the only way back to a release with fewer migrations than the database has: migrations only go forward. The data written
# since the update is lost with it; neo kept a copy of it (pre-rollback-<version>.db) before the helper was asked.
#
# A copy holds sign-ins of its own time. In a rollback the owner asked for, everybody is signed out in the restored file before
# the release moves: by the command of an installed release, as neo, one release after the other until one has done it. When
# none does, the database stays as it was and so does the release.
# The automatic undo of an update signs nobody out: the copy it takes is the one stage 40 made minutes before, in the same run.
# When there is no copy of this run, the undo is as strict as a rollback that was asked for.
#
# Nothing here is chosen by a client: the helper checked that <release> is an installed release folder other than the running one
# and that the copy exists; this script checks the same again, as root, before it stops anything.
#
# Exit 6: the release could not be switched and the database copy is already in place, so the release that was running runs on the
# older database. The callers say so (update_undo, recover.sh).
#
# A fourth argument `--auto` is the undo of an update that did not stay up (run.sh and recover.sh): the status of the run is then
# written by the caller, not here, and `with-db` takes the newest copy stage 40 made with neod stopped
# (backup-pre-upgrade/<time>-<release>/, restored through the neo user like the other copy) before the online
# `pre-update-<release>.db`: first of all the one of this run. `--boot` is `--auto` at boot, before neo.service starts (recover.sh): neod is neither stopped nor
# started nor waited for, because the unit that runs this one is ordered before it. `--boot-again` is `--boot` for a
# rollback the owner asked for, run again by recover.sh.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

AUTO=0
BOOT=0
# whether the owner asked for this rollback (also when it is run again at boot); the undo of an update nobody asked for
ASKED=1

fail() {
	update_say "$1"
	if [ "$AUTO" -eq 0 ]; then update_status "$RUN_ID" rollback failed "${2:--}" "$RELEASE" "$1"; fi
	return "${2:-1}"
}

# upgrade_copies: the folders `backup-pre-upgrade/<UTC time>-<release>` of stage 40 that hold a regular neo.db, oldest name first.
upgrade_copies() {
	local root="$NEO_UPDATE_STATE/backup-pre-upgrade" dir
	[ -d "$root" ] && [ ! -L "$root" ] || return 0
	for dir in "$root"/*; do
		[[ "${dir##*/}" =~ ^[0-9]{8}T[0-9]{6}Z-(.+)$ ]] || continue
		[ "${BASH_REMATCH[1]}" = "$RELEASE" ] || continue
		[ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$dir/neo.db" ] && [ ! -L "$dir/neo.db" ] || continue
		printf '%s\n' "$dir"
	done
}

newest_upgrade_copy() {
	local best
	best="$(upgrade_copies | tail -n 1)"
	[ -n "$best" ] || return 1
	printf '%s' "$best"
}

# own_upgrade_copy: the copy stage 40 made in the run that is being undone. run.sh writes status.json when the run starts, so
# that copy is newer than the file, and it is not newer than now: one from a time the clock was ahead is not this run's. A
# run.sh of an earlier release writes the same file, so this holds for the update that brings this script.
own_upgrade_copy() {
	local status="$NEO_UPDATE_ROOT/status.json" now="$NEO_UPDATE_ROOT/.now" dir best=""
	update_root_owned "$status" f || return 1
	[ "$(update_json_field "$status" runId)" = "$RUN_ID" ] && [ "$(update_json_field "$status" kind)" = update ] || return 1
	rm -f "$now"
	: >"$now" || return 1
	while IFS= read -r dir; do
		[ -n "$dir" ] && [ "$dir/neo.db" -nt "$status" ] && [ ! "$dir/neo.db" -nt "$now" ] || continue
		if [ -z "$best" ] || [ "$dir/neo.db" -nt "$best/neo.db" ]; then best="$dir"; fi
	done < <(upgrade_copies)
	rm -f "$now"
	[ -n "$best" ] || return 1
	printf '%s' "$best"
}

# restore_file <source> <destination>: the file is read and written with neo's rights, never by root, because neo owns both places.
restore_file() {
	rm -f "$2.restore"
	if ! runuser -u "$NEO_UPDATE_USER" -- sh -c 'umask 077 && cat -- "$1" > "$2"' sh "$1" "$2.restore" || ! mv -f "$2.restore" "$2"; then
		rm -f "$2.restore"
		return 1
	fi
}

# The database as it is now, with its -wal and -shm, waits beside under a name with the run's id until the restored one is in
# place and, where that is due, signed out. The id is what tells a run that is run again from a new one.
KEPT=.before-rollback

# set_aside <database>: what this run already put aside before it was interrupted stays as it is, because what is at
# <database> by now may be the restored copy. Only what had not been moved yet goes after it.
set_aside() {
	local suffix
	if [ -e "$1$KEPT" ]; then
		[ ! -e "$1" ] || return 0
		for suffix in -wal -shm; do
			if [ -e "$1$suffix" ]; then mv -f -T "$1$suffix" "$1$suffix$KEPT" || return 1; fi
		done
		return 0
	fi
	[ -e "$1" ] || return 0
	rm -f "$1-wal$KEPT" "$1-shm$KEPT"
	mv -f -T "$1" "$1$KEPT" || return 1
	for suffix in -wal -shm; do
		if [ -e "$1$suffix" ]; then mv -f -T "$1$suffix" "$1$suffix$KEPT" || return 1; fi
	done
}

put_back() {
	local suffix
	for suffix in "" -wal -shm; do
		rm -f "$1$suffix"
		if [ -e "$1$suffix$KEPT" ]; then mv -f -T "$1$suffix$KEPT" "$1$suffix" || update_say "neo.db$suffix stays at $1$suffix$KEPT"; fi
	done
}

# sign_out <database>: the running release first, then the other installed ones, until one has done it. A release from before
# the command, or one that cannot start any more, leaves it to the next.
sign_out() {
	local release running i releases
	running="$NEO_UPDATE_OPT/$(readlink "$NEO_UPDATE_OPT/current" 2>/dev/null)"
	releases=("$NEO_UPDATE_OPT"/releases/*)
	releases+=("$NEO_UPDATE_OPT/current")
	for ((i = ${#releases[@]} - 1; i >= 0; i--)); do
		release="${releases[i]}"
		if [ "$release" = "$running" ] || [ ! -x "$release/node/bin/node" ]; then continue; fi
		runuser -u "$NEO_UPDATE_USER" -- "$release/node/bin/node" "$release/app/dist/cli/neo.js" signin sign-out-database "$1" && return 0
		update_say "release ${release##*/} could not sign the database copy out"
	done
	return 1
}

wait_for_neo() {
	local port bind hosts host i
	# A worker has no panel: it is back when the agent says it runs the release (the same check as after an update).
	if update_is_worker; then
		for i in $(seq 1 60); do
			if update_agent_says "$RELEASE"; then return 0; fi
			sleep 1
		done
		return 1
	fi
	port="$(sed -n 's/^NEO_PORT=//p' "$NEO_UPDATE_ENV" 2>/dev/null | tail -n 1)"
	bind="$(sed -n 's/^NEO_BIND=//p' "$NEO_UPDATE_ENV" 2>/dev/null | tail -n 1)"
	hosts=(127.0.0.1)
	case "$bind" in '' | 0.0.0.0 | :: | 127.0.0.1) ;; *) hosts+=("$bind") ;; esac
	for i in $(seq 1 60); do
		if systemctl is-active --quiet neo.service; then
			for host in "${hosts[@]}"; do
				if curl -fsS --max-time 2 -o /dev/null "http://$host:${port:-8080}/healthz" 2>/dev/null; then return 0; fi
			done
		fi
		sleep 1
	done
	return 1
}

# neo and what is PartOf it: stopping neo.service stops the power button service, the Drop socket and the Drop file process too,
# and starting neo.service does not bring them back.
start_neo() {
	# a worker has no neo.service, and none of what is PartOf it
	if update_is_worker; then return 0; fi
	systemctl start neo.service || true
	systemctl start --no-block neo-drop-files.service neo-drop-public.socket neo-signin-public.socket neo-power.service 2>/dev/null || true
}

main() {
	RUN_ID="${1:-}"
	RELEASE="${2:-unknown}"
	local mode="${3:-}" target active copy db upgrade_copy="" file sign_out_due=1 signed=0
	case "${4:-}" in
	'') ;;
	--auto)
		AUTO=1
		ASKED=0
		;;
	--boot)
		AUTO=1
		BOOT=1
		ASKED=0
		;;
	--boot-again)
		AUTO=1
		BOOT=1
		;;
	*)
		RELEASE=unknown
		fail "bad arguments; nothing was changed" 2
		return 2
		;;
	esac
	[[ "$RUN_ID" =~ $NEO_UPDATE_RUN_ID_RE ]] || {
		echo "neo-update: the run id is not a run id" >&2
		return 2
	}
	KEPT="$KEPT-$RUN_ID"
	if ! [[ "$RELEASE" =~ $NEO_UPDATE_VERSION_RE ]] || { [ "$mode" != with-db ] && [ "$mode" != no-db ]; }; then
		RELEASE=unknown
		fail "bad arguments; nothing was changed" 2
		return 2
	fi
	# the status of a rollback says whether it restores the database, so a boot-time rerun (recover.sh) does the same
	if [ "$mode" = with-db ]; then UPDATE_RESTORE_DB=true; else UPDATE_RESTORE_DB=false; fi
	target="$NEO_UPDATE_OPT/releases/$RELEASE"
	active="$(readlink "$NEO_UPDATE_OPT/current" 2>/dev/null || true)"
	copy="$NEO_UPDATE_STATE/backups/pre-update-$RELEASE.db"
	db="$NEO_UPDATE_STATE/neo.db"

	update_root_owned "$target" d || {
		fail "release $RELEASE is not installed; nothing was changed" 3
		return 3
	}
	[ "$active" != "releases/$RELEASE" ] || {
		fail "release $RELEASE is the one that is running; nothing was changed" 3
		return 3
	}
	# The release runs on the Node its `node` link names; a release that has none, or whose Node is gone, cannot start on the Node of
	# the one that runs now (another major means other native modules), so it is refused before neo is stopped.
	[ -x "$target/node/bin/node" ] || {
		fail "release $RELEASE has no Node that runs ($target/node); nothing was changed" 3
		return 3
	}
	# An encrypted host builds its unlock environment from the release that runs. A release from before preboot encryption has no unlock program:
	# every later build fails, its panel says nothing and holds no reboot back, and it does not know the record of a move (Drives would treat the old
	# system disk as an ordinary one). The image that is there keeps working. By hand this is refused; the undo of an update that did not stay up goes
	# on, because a release that does not run is worse.
	if [ -f "$NEO_UPDATE_PREBOOT_CONF" ] && [ ! -f "$target/app/dist/preboot/main.js" ]; then
		if [ "$AUTO" -eq 0 ]; then
			fail "release $RELEASE is from before preboot encryption and this host is encrypted: it could not rebuild the unlock environment; nothing was changed" 3
			return 3
		fi
		update_say "warning: release $RELEASE is from before preboot encryption: the unlock environment cannot be rebuilt while it runs. Update again before the next kernel update."
	fi
	if [ "$mode" = with-db ]; then
		# The undo of an update prefers the copy stage 40 made with neod stopped: it holds the last write before the update.
		if [ "$AUTO" -eq 1 ]; then
			if upgrade_copy="$(own_upgrade_copy)"; then
				# made minutes ago in the run that is undone: it brings back nothing that ended since
				[ "$ASKED" -eq 1 ] || sign_out_due=0
			else
				upgrade_copy="$(newest_upgrade_copy || true)"
			fi
		fi
		if [ -z "$upgrade_copy" ] && { [ -L "$copy" ] || [ ! -f "$copy" ]; }; then
			fail "there is no database copy for $RELEASE; nothing was changed" 3
			return 3
		fi
	fi

	if [ "$AUTO" -eq 0 ]; then update_status "$RUN_ID" rollback running - "$RELEASE" -; fi
	update_say "rollback to $RELEASE ($mode), run $RUN_ID"
	if [ "$BOOT" -eq 0 ] && ! update_is_worker; then systemctl stop neo.service; fi

	if [ "$mode" = with-db ]; then
		update_say "restoring the database copy"
		if ! set_aside "$db"; then
			put_back "$db"
			if [ "$BOOT" -eq 0 ]; then start_neo; fi
			fail "the database could not be set aside; nothing was changed" 4
			return 4
		fi
		rm -f "$db-wal" "$db-shm"
		# The copy and the folder belong to neo, which could swap the file for a link between the check above and here: neo
		# itself reads it and writes the new file (umask 077), so root never opens a path that neo controls. Whatever stood
		# at `$db.restore` goes first (neo is stopped now).
		if [ -n "$upgrade_copy" ]; then
			# neo.db, and the -wal and -shm of the same moment when the copy has them
			if ! restore_file "$upgrade_copy/neo.db" "$db"; then
				put_back "$db"
				if [ "$BOOT" -eq 0 ]; then start_neo; fi
				fail "the database copy could not be restored; the release was not changed" 4
				return 4
			fi
			for file in neo.db-wal neo.db-shm; do
				if [ -f "$upgrade_copy/$file" ] && [ ! -L "$upgrade_copy/$file" ]; then
					restore_file "$upgrade_copy/$file" "$NEO_UPDATE_STATE/$file" || update_say "$file of the copy could not be restored"
				fi
			done
		elif ! restore_file "$copy" "$db"; then
			put_back "$db"
			if [ "$BOOT" -eq 0 ]; then start_neo; fi
			fail "the database copy could not be restored; the release was not changed" 4
			return 4
		fi
		if [ "$sign_out_due" -eq 1 ]; then
			update_say "signing everybody out in the restored database"
			if ! sign_out "$db"; then
				put_back "$db"
				if [ "$BOOT" -eq 0 ]; then start_neo; fi
				fail "the sign-ins of the database copy could not be ended; nothing was changed" 4
				return 4
			fi
			signed=1
			# the caller of the undo writes the status, and says this in it
			if [ "$ASKED" -eq 0 ]; then update_note_signed_out "$RUN_ID"; fi
		fi
		rm -f "$db$KEPT" "$db-wal$KEPT" "$db-shm$KEPT"
	fi

	# The Node is part of the release (<release>/node, and /opt/neo/node is a link to current/node): this is its switch as well.
	# the reboot is held before the switch: a power cut right after it leaves a run that recover.sh only calls done
	update_preboot_hold "$RELEASE"
	if ! { ln -sfn "releases/$RELEASE" "$NEO_UPDATE_OPT/current.new" && mv -T "$NEO_UPDATE_OPT/current.new" "$NEO_UPDATE_OPT/current"; }; then
		# nothing was switched: the images are built with the release that still runs, which ends the hold
		if [ "$BOOT" -eq 1 ]; then
			[ ! -f "$NEO_UPDATE_PREBOOT_CONF" ] || systemctl start --no-block neo-preboot-refresh.service 2>/dev/null || true
		else
			start_neo
			update_preboot_refresh "${active#releases/}"
		fi
		if [ "$mode" != with-db ]; then
			fail "the release could not be switched; the one that ran keeps running" 4
			return 4
		fi
		# the database copy was put back before the switch: this is not "nothing changed"
		local ran="${active#releases/}" newer said
		said="The release could not be switched: $ran still runs, but its database is already the copy from before the update to $RELEASE."
		# said in the log only: the status has no room beside the path of what was saved
		[ "$signed" -eq 0 ] || update_say "everybody is signed out in it: approve each browser again on this server"
		# neod saves the database it is about to replace (a rollback started in the panel); a next rollback writes over that file
		newer="$NEO_UPDATE_STATE/backups/pre-rollback-$ran.db"
		if [ "$AUTO" -eq 0 ] && [ -f "$newer" ] && [ "$newer" -nt "$copy" ]; then
			fail "$said Run the rollback again, but first copy away what was saved since then: $newer" 6
		else
			fail "$said What was saved since then is not in neod now. Run the rollback with the database again." 6
		fi
		return 6
	fi
	# The helper keeps the code and the Node it started with: stop it, as stage 67 does on every update, so the socket starts it again
	# from the release that runs now.
	systemctl stop neo-helper.service 2>/dev/null || true
	# The same for Memory's search index: its socket starts it again. A release without it has no code at that path, and a neod
	# of such a release never asks.
	systemctl stop neo-memory.service 2>/dev/null || true
	# The newest modification time marks the release activated last (stage 40 keeps the newest ones).
	touch "$target"
	if [ "$BOOT" -eq 1 ]; then
		# not waited for: neo.service starts after this unit, and a build takes minutes
		[ ! -f "$NEO_UPDATE_PREBOOT_CONF" ] || systemctl start --no-block neo-preboot-refresh.service 2>/dev/null || true
		# neo.service starts after the unit that runs this (Before=neo.service); starting it from here would wait for ourselves
		update_say "current points at releases/$RELEASE; neo.service starts after this unit"
		return 0
	fi
	update_say "current points at releases/$RELEASE; starting neo.service"
	start_neo

	if wait_for_neo; then
		update_say "neod answers"
		update_preboot_refresh "$RELEASE"
		if [ "$AUTO" -eq 0 ]; then update_status "$RUN_ID" rollback succeeded 0 "$RELEASE" -; fi
		return 0
	fi
	fail "neod did not answer within 60 seconds after the rollback (journalctl -u neo.service)" 5
	return 5
}

main "$@"
exit $?
