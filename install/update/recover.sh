#!/usr/bin/env bash
# shellcheck disable=SC2034  # the UPDATE_* variables are read by lib.sh
# neo update, at boot (neo-update-recover.service, ordered before neo.service): finishes what a restart of the host interrupted.
# Only a run whose status.json still says `starting` or `running` is touched, and never an installer is started here.
#
#   update, `current` already at the new release      -> the same undo as the health gate (rollback.sh --boot): the old release is
#                                                        switched back before neod starts; status `rolled-back`, reason "interrupted
#                                                        by a restart of the host"
#   update, `current` at the old release, and the undo had started (the `undoing` marker names the run)
#                                                     -> status `rolled-back`, reason "interrupted by a restart during the undo"
#   update, `current` still at the old release        -> status `failed`, "interrupted before the switch; nothing was changed"
#   rollback, `current` already at that release      -> status `succeeded` (the switch was made; running it again would be refused)
#   rollback                                          -> the rollback is run again (the database copy too, when it asked for it)
#
# An update that ends here, one way or the other, also loses its staged leftovers (the unpacked tree, staged.json, staged-files).
#
# neo.service starts after this unit by itself, so nothing here starts or waits for it. Spec 3.7 "Health gate and automatic undo".
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

main() {
	local status="$NEO_UPDATE_ROOT/status.json" run_id kind state version current mode
	[ -e "$status" ] || return 0
	if ! update_root_owned "$status" f; then
		update_say "status.json is not root's; leaving it alone"
		return 0
	fi
	state="$(update_json_field "$status" state)"
	case "$state" in starting | running) ;; *) return 0 ;; esac
	run_id="$(update_json_field "$status" runId)"
	kind="$(update_json_field "$status" kind)"
	version="$(update_json_field "$status" version)"
	[[ "$run_id" =~ $NEO_UPDATE_RUN_ID_RE ]] && [[ "$version" =~ $NEO_UPDATE_VERSION_RE ]] || {
		update_say "status.json is not in the expected form; leaving it alone"
		return 0
	}
	UPDATE_FROM="$(update_json_field "$status" from)"
	UPDATE_FROM_MIGRATIONS="$(update_json_field "$status" fromMigrations)"
	UPDATE_TO_MIGRATIONS="$(update_json_field "$status" toMigrations)"
	UPDATE_CHANNEL="$(update_json_field "$status" channel)"
	UPDATE_KEY_ID="$(update_json_field "$status" keyId)"
	UPDATE_REASON=""
	current="$(readlink "$NEO_UPDATE_OPT/current" 2>/dev/null || true)"

	case "$kind" in
	update)
		if [ "$current" = "releases/$version" ] && [[ "$UPDATE_FROM" =~ $NEO_UPDATE_VERSION_RE ]]; then
			mode=no-db
			[ "$UPDATE_FROM_MIGRATIONS" = "$UPDATE_TO_MIGRATIONS" ] || mode=with-db
			update_undo "$run_id" "$UPDATE_FROM" "$mode" "interrupted by a restart of the host" "$version" --boot || true
		elif [[ "$UPDATE_FROM" =~ $NEO_UPDATE_VERSION_RE ]] && [ "$current" = "releases/$UPDATE_FROM" ] && update_undo_started "$run_id"; then
			# The automatic undo had already switched back (the database copy is restored before the switch) when the host went down:
			# the new release did run, and what neod saved while it ran is gone with the copy. Not "nothing was changed".
			update_say "the update to $version was installed and undone; a restart came in the middle of the undo"
			UPDATE_REASON="interrupted by a restart during the undo"
			update_status "$run_id" update rolled-back - "$version" "The update was undone and $UPDATE_FROM is running again$(update_signed_out_text "$run_id")"
			rm -f "$NEO_UPDATE_ROOT/undoing"
		else
			update_say "the update to $version was interrupted before the switch; nothing was changed"
			UPDATE_REASON="interrupted before the switch; nothing was changed"
			update_status "$run_id" update failed - "$version" "The update was interrupted by a restart of the host; nothing was changed"
		fi
		update_clear_staged
		;;
	rollback)
		UPDATE_RESTORE_DB="$(update_json_field "$status" restoreDatabase)"
		mode=no-db
		[ "$UPDATE_RESTORE_DB" != true ] || mode=with-db
		if [ "$current" = "releases/$version" ]; then
			# The switch was made (the database copy is restored before it) and the host went down before the status was written.
			# Running it again would be refused ("is the one that is running"), and the run did succeed.
			update_say "a rollback to $version had already switched when the host restarted: nothing to run again"
			update_status "$run_id" rollback succeeded 0 "$version" -
		else
			update_say "a rollback to $version was interrupted by a restart of the host: running it again ($mode)"
			local rc=0 again="sudo neo update rollback $version" left=""
			[ "$mode" != with-db ] || again="$again --with-db"
			bash "$HERE/rollback.sh" "$run_id" "$version" "$mode" --boot-again || rc=$?
			if [ "$rc" -eq 0 ]; then
				update_status "$run_id" rollback succeeded 0 "$version" -
			else
				[ "$rc" -ne 6 ] || left=": the database is already the older copy, the release was not switched"
				update_status "$run_id" rollback failed - "$version" "The rollback was interrupted by a restart of the host and could not be finished$left ($again)"
			fi
		fi
		;;
	esac
	return 0
}

main "$@"
exit $?
