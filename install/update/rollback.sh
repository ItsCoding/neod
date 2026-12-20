#!/usr/bin/env bash
# neo rollback: points /opt/neo/current back at an installed release and restarts neo, as root, in the transient systemd unit
# `neo-update` (started by `neo.update.rollback` of neo-helper). Arguments: <run id> <release> <with-db|no-db>.
#
# With `with-db` the database copy made before the update (/var/lib/neo/backups/pre-update-<release>.db) replaces neo.db while neo
# is stopped (the -wal and -shm files of the newer release are removed first, they would be replayed onto the old file). That is
# the only way back to a release with fewer migrations than the database has: migrations only go forward. The data written
# since the update is lost with it; neo kept a copy of it (pre-rollback-<version>.db) before the helper was asked.
#
# Nothing here is chosen by a client: the helper checked that <release> is an installed release folder other than the running one
# and that the copy exists; this script checks the same again, as root, before it stops anything.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

fail() {
	update_say "$1"
	update_status "$RUN_ID" rollback failed "${2:--}" "$RELEASE" "$1"
	return "${2:-1}"
}

wait_for_neo() {
	local port bind hosts host i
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
	systemctl start neo.service || true
	systemctl start --no-block neo-drop-files.service neo-drop-public.socket neo-power.service 2>/dev/null || true
}

main() {
	RUN_ID="${1:-}"
	RELEASE="${2:-unknown}"
	local mode="${3:-}" target active copy db
	[[ "$RUN_ID" =~ $NEO_UPDATE_RUN_ID_RE ]] || {
		echo "neo-update: the run id is not a run id" >&2
		return 2
	}
	if ! [[ "$RELEASE" =~ $NEO_UPDATE_VERSION_RE ]] || { [ "$mode" != with-db ] && [ "$mode" != no-db ]; }; then
		RELEASE=unknown
		fail "bad arguments; nothing was changed" 2
		return 2
	fi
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
	if [ "$mode" = with-db ] && { [ -L "$copy" ] || [ ! -f "$copy" ]; }; then
		fail "there is no database copy for $RELEASE; nothing was changed" 3
		return 3
	fi

	update_status "$RUN_ID" rollback running - "$RELEASE" -
	update_say "rollback to $RELEASE ($mode), run $RUN_ID"
	systemctl stop neo.service

	if [ "$mode" = with-db ]; then
		update_say "restoring the database copy"
		rm -f "$db-wal" "$db-shm"
		# The copy and the folder belong to neo, which could swap the file for a link between the check above and here: neo
		# itself reads it and writes the new file (umask 077), so root never opens a path that neo controls. Whatever stood
		# at `$db.restore` goes first (neo is stopped now).
		rm -f "$db.restore"
		if ! runuser -u "$NEO_UPDATE_USER" -- sh -c 'umask 077 && cat -- "$1" > "$2"' sh "$copy" "$db.restore" || ! mv -f "$db.restore" "$db"; then
			rm -f "$db.restore"
			start_neo
			fail "the database copy could not be restored; the release was not changed" 4
			return 4
		fi
	fi

	# The Node is part of the release (<release>/node, and /opt/neo/node is a link to current/node): this is its switch as well.
	ln -sfn "releases/$RELEASE" "$NEO_UPDATE_OPT/current.new"
	mv -T "$NEO_UPDATE_OPT/current.new" "$NEO_UPDATE_OPT/current"
	# The helper keeps the code and the Node it started with: stop it, as stage 67 does on every update, so the socket starts it again
	# from the release that runs now.
	systemctl stop neo-helper.service 2>/dev/null || true
	# The newest modification time marks the release activated last (stage 40 keeps the newest ones).
	touch "$target"
	update_say "current points at releases/$RELEASE; starting neo.service"
	start_neo

	if wait_for_neo; then
		update_say "neod answers"
		update_status "$RUN_ID" rollback succeeded 0 "$RELEASE" -
		return 0
	fi
	fail "neod did not answer within 60 seconds after the rollback (journalctl -u neo.service)" 5
	return 5
}

main "$@"
exit $?
