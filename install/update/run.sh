#!/usr/bin/env bash
# shellcheck disable=SC2034  # the UPDATE_* variables are read by lib.sh
# neo update: runs the installer of the release that neo-helper staged in /var/lib/neo-update/staged, as root, in the transient
# systemd unit `neo-update` (started by `neo.update.apply` of neo-helper, so it survives the restart of neo.service). The only
# argument is the run id the helper made. Output goes to /var/lib/neo-update/install.log (the unit's StandardOutput).
#
# What it keeps true: status.json always says where the run is (running, then succeeded, failed or rolled-back); when the
# installer fails before it switched the release, neo.service is started again so the panel can show the failure; when it fails
# after the switch, or finishes but neod does not answer with the new version (the health gate), the old release comes back by
# itself, once (rollback.sh --auto) and the run ends `rolled-back`. A run that stays up writes `highest.json` and keeps the three
# signed files of the build in kept/<version>/ (spec 3.7, for the second box).
#
# This runs the install.sh of a release a key this host trusts signed, as root. What bounds it: the helper checked the signature,
# the version rules and the archive's hash as root before it unpacked anything, wrote `staged.json` (which this script requires:
# there is no unsigned path), and the staged tree is checked here again (root-owned, nobody else can write it) before anything runs.
# There is no version comparison in shell (`sort -V` is not semver): `highestAfter` comes from the helper.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

# stop <run id> <version> <message>: the run cannot start; nothing was changed.
stop() {
	update_say "$3; nothing was started"
	update_status "$1" update failed - "$2" "$3"
	update_clear_staged
}

main() {
	local run_id="${1:-}" staged version rc flag flags info status current switched mode reason
	local rec_version highest_after
	[[ "$run_id" =~ $NEO_UPDATE_RUN_ID_RE ]] || {
		echo "neo-update: the run id is not a run id" >&2
		return 2
	}
	staged="$NEO_UPDATE_ROOT/staged"
	info="$NEO_UPDATE_ROOT/staged.json"
	status="$NEO_UPDATE_ROOT/status.json"
	version="$(tr -d '\n' <"$staged/neo/VERSION" 2>/dev/null || true)"
	if ! [[ "$version" =~ $NEO_UPDATE_VERSION_RE ]] ||
		! update_root_owned "$staged" d ||
		! update_root_owned "$staged/neo" d ||
		! update_root_owned "$staged/neo/install" d ||
		! update_root_owned "$staged/neo/install/install.sh" f ||
		! update_root_owned "$staged/neo/VERSION" f; then
		update_say "the staged release is missing or not intact; nothing was started"
		update_status "$run_id" update failed - "unknown" "The staged release is missing or not intact"
		update_clear_staged
		return 3
	fi

	# The record the helper wrote after its signature check. Without it nothing is installed.
	rec_version=""
	if update_root_owned "$info" f; then rec_version="$(update_json_field "$info" version)"; fi
	UPDATE_CHANNEL="$(update_json_field "$info" channel)"
	UPDATE_KEY_ID="$(update_json_field "$info" keyId)"
	highest_after="$(update_json_field "$info" highestAfter)"
	if [ "$rec_version" != "$version" ] ||
		! [[ "$UPDATE_KEY_ID" =~ ^[0-9A-F]{16}$ ]] ||
		! [[ "$highest_after" =~ $NEO_UPDATE_VERSION_RE ]]; then
		stop "$run_id" "$version" "The staged release has no record of a signature check"
		return 3
	fi
	case "$UPDATE_CHANNEL" in release | beta | nightly | local) ;; *)
		stop "$run_id" "$version" "The staged release has no record of a signature check"
		return 3
		;;
	esac

	# What the helper's `apply` put into status.json: the release this one replaces and the migration counts of both. Root measures
	# them again here when the file lacks them.
	UPDATE_FROM=""
	UPDATE_FROM_MIGRATIONS=""
	UPDATE_TO_MIGRATIONS=""
	if update_root_owned "$status" f; then
		UPDATE_FROM="$(update_json_field "$status" from)"
		UPDATE_FROM_MIGRATIONS="$(update_json_field "$status" fromMigrations)"
		UPDATE_TO_MIGRATIONS="$(update_json_field "$status" toMigrations)"
	fi
	current="$(readlink "$NEO_UPDATE_OPT/current" 2>/dev/null || true)"
	if ! [[ "$UPDATE_FROM" =~ $NEO_UPDATE_VERSION_RE ]]; then UPDATE_FROM="${current#releases/}"; fi
	if ! [[ "$UPDATE_FROM_MIGRATIONS" =~ ^[0-9]+$ ]]; then
		UPDATE_FROM_MIGRATIONS="$(update_journal_count "$NEO_UPDATE_OPT/current/app/drizzle/meta/_journal.json")"
	fi
	if ! [[ "$UPDATE_TO_MIGRATIONS" =~ ^[0-9]+$ ]]; then
		UPDATE_TO_MIGRATIONS="$(update_journal_count "$staged/neo/app/drizzle/meta/_journal.json")"
	fi
	UPDATE_REASON=""

	update_status "$run_id" update running - "$version" -
	update_say "update to $version ($UPDATE_CHANNEL, signed with $UPDATE_KEY_ID), run $run_id"
	flags=()
	while IFS= read -r flag; do flags+=("$flag"); done < <(update_flags)
	update_say "install.sh ${flags[*]}"

	(cd "$staged/neo" && bash "$staged/neo/install/install.sh" "${flags[@]}")
	rc=$?

	switched=0
	[ "$(readlink "$NEO_UPDATE_OPT/current" 2>/dev/null || true)" = "releases/$version" ] && switched=1

	if [ "$switched" -eq 0 ]; then
		# Nothing to undo: the release this host runs is the one it ran before.
		if [ "$rc" -eq 0 ]; then
			update_say "the installer finished but did not switch to $version"
			update_status "$run_id" update failed 0 "$version" "The installer finished but did not switch to the new release; nothing was changed"
			rc=1
		else
			update_say "the installer failed with exit code $rc before the switch"
			update_status "$run_id" update failed "$rc" "$version" "The installer failed (exit code $rc); nothing was changed"
		fi
		# Stage 40 stops neo.service before it swaps the release; a failure later leaves it stopped. Start whatever is `current`
		# now, so the panel can show this log. A worker has no neo.service: nothing to start.
		if ! update_is_worker && ! systemctl is-active --quiet neo.service; then
			update_say "starting neo.service again"
			systemctl start neo.service || update_say "neo.service did not start (systemctl status neo.service)"
			# the Drop socket and file process, and the power button service, are PartOf neo: stopped with it, not started again by it
			systemctl start --no-block neo-drop-files.service neo-drop-public.socket neo-signin-public.socket neo-power.service 2>/dev/null || true
		fi
		update_clear_staged
		return "$rc"
	fi

	# The switch happened. The release must be up and answering with its own version, or the old one comes back.
	if [ "$rc" -eq 0 ]; then
		update_say "the installer finished; waiting for neod to answer with $version"
		if update_health_ok "$version" "$NEO_UPDATE_HEALTH_SECONDS"; then
			update_say "neod answers with $version"
			update_preboot_refresh "$version"
			update_write_highest "$highest_after"
			update_keep_build "$version"
			update_status "$run_id" update succeeded 0 "$version" -
			update_clear_staged
			return 0
		fi
		reason="neod did not answer with $version within $((NEO_UPDATE_HEALTH_SECONDS / 60)) minutes of the install, or stopped answering"
	else
		update_say "the installer failed with exit code $rc after the switch"
		reason="The installer failed (exit code $rc) after the release was switched"
	fi

	mode=no-db
	[ "$UPDATE_FROM_MIGRATIONS" = "$UPDATE_TO_MIGRATIONS" ] || mode=with-db
	update_undo "$run_id" "$UPDATE_FROM" "$mode" "$reason" "$version" || true
	# Undone or not, the unpacked build is of no use any more: the next update stages again.
	update_clear_staged
	return 1
}

main "$@"
exit $?
