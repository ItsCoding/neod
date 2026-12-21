#!/usr/bin/env bash
# neo update: runs the installer of the release that neo-helper staged in /var/lib/neo-update/staged, as root, in the transient
# systemd unit `neo-update` (started by `neo.update.apply` of neo-helper, so it survives the restart of neo.service). The only
# argument is the run id the helper made. Output goes to /var/lib/neo-update/install.log (the unit's StandardOutput).
#
# What it keeps true: status.json always says where the run is (running, then succeeded or failed with the exit code); when the
# installer fails, neo.service is started again, so the panel is there to show the failure (stage 40 stops the service before it
# swaps the release and a failed later stage would leave it stopped). It never passes anything but the flags of update_flags.
#
# This runs the install.sh of the release the owner uploaded, as root: that is root code execution chosen by the owner. What
# bounds it: the staged tree was unpacked by root from a root-owned copy whose SHA-256 the owner gave, and is checked here again
# (root-owned, nobody else can write it) before anything runs.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

main() {
	local run_id="${1:-}" staged version rc flag flags
	[[ "$run_id" =~ $NEO_UPDATE_RUN_ID_RE ]] || {
		echo "neo-update: the run id is not a run id" >&2
		return 2
	}
	staged="$NEO_UPDATE_ROOT/staged"
	version="$(tr -d '\n' <"$staged/neo/VERSION" 2>/dev/null || true)"
	if ! [[ "$version" =~ $NEO_UPDATE_VERSION_RE ]] ||
		! update_root_owned "$staged" d ||
		! update_root_owned "$staged/neo" d ||
		! update_root_owned "$staged/neo/install" d ||
		! update_root_owned "$staged/neo/install/install.sh" f ||
		! update_root_owned "$staged/neo/VERSION" f; then
		update_say "the staged release is missing or not intact; nothing was started"
		update_status "$run_id" update failed - "unknown" "The staged release is missing or not intact"
		return 3
	fi

	update_status "$run_id" update running - "$version" -
	update_say "update to $version, run $run_id"
	flags=()
	while IFS= read -r flag; do flags+=("$flag"); done < <(update_flags)
	update_say "install.sh ${flags[*]}"

	(cd "$staged/neo" && bash "$staged/neo/install/install.sh" "${flags[@]}")
	rc=$?

	if [ "$rc" -eq 0 ]; then
		update_say "the installer finished"
		update_status "$run_id" update succeeded 0 "$version" -
		rm -rf "$staged"
	else
		update_say "the installer failed with exit code $rc"
		# Stage 40 stops neo.service before it swaps the release; a failure after that leaves it stopped. Start whatever is
		# `current` now, so the panel can show this log and offer a rollback. A worker has no neo.service: nothing to start.
		if ! update_is_worker && ! systemctl is-active --quiet neo.service; then
			update_say "starting neo.service again"
			systemctl start neo.service || update_say "neo.service did not start (systemctl status neo.service)"
			# the Drop socket and file process, and the power button service, are PartOf neo: stopped with it, not started again by it
			systemctl start --no-block neo-drop-files.service neo-drop-public.socket neo-power.service 2>/dev/null || true
		fi
		update_status "$run_id" update failed "$rc" "$version" "The installer failed (exit code $rc)"
	fi
	return "$rc"
}

main "$@"
exit $?
