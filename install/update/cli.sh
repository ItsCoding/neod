#!/usr/bin/env bash
# shellcheck disable=SC2034  # the UPDATE_* variables are read by lib.sh
# The root commands behind `neo update ...` (install/bin/neo hands them over as root; a user that is not root never gets here):
#
#   neo update rollback <version> [--with-db]   switches back to a release folder of /opt/neo/releases (never `current`): starts
#                                               rollback.sh in the transient unit `neo-update`, the way the helper does. This is
#                                               the way back when the panel is down or an update left the host in a state the
#                                               panel cannot show.
#   neo update keys                             lists the release keys this host trusts (id, name, scope, where). Read only.
#
# There is no command to allow an unsigned build and none to add a key: a key arrives only with a release that an earlier key
# signed (spec 3.7), or, on a host that lost its key, by root running that release's install.sh by hand.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=keys.sh
. "$HERE/keys.sh"

NEO_UPDATE_KEYS="${NEO_UPDATE_KEYS:-$HERE/keys}"
NEO_UPDATE_HOST_KEYS="${NEO_UPDATE_HOST_KEYS:-/etc/neo/update-keys.d}"

usage() {
	echo "usage: neo update rollback <version> [--with-db]" >&2
	echo "       neo update keys" >&2
	return 2
}

new_run_id() {
	od -An -N8 -tx1 /dev/urandom | tr -d ' \n'
}

cmd_keys() {
	if [ "$#" -ne 0 ]; then
		usage
		return 2
	fi
	update_list_keys "$NEO_UPDATE_KEYS" "$NEO_UPDATE_KEYS/nightly" "$NEO_UPDATE_HOST_KEYS"
}

cmd_rollback() {
	local release="" with_db=no-db arg target active copy run_id
	for arg in "$@"; do
		case "$arg" in
		--with-db) with_db=with-db ;;
		-*)
			usage
			return 2
			;;
		*)
			if [ -n "$release" ]; then
				usage
				return 2
			fi
			release="$arg"
			;;
		esac
	done
	[ -n "$release" ] || {
		usage
		return 2
	}
	[[ "$release" =~ $NEO_UPDATE_VERSION_RE ]] || {
		echo "neo update: that is not a release version" >&2
		return 2
	}
	target="$NEO_UPDATE_OPT/releases/$release"
	update_root_owned "$target" d || {
		echo "neo update: $release is not an installed release (ls $NEO_UPDATE_OPT/releases)" >&2
		return 3
	}
	active="$(readlink "$NEO_UPDATE_OPT/current" 2>/dev/null || true)"
	[ "$active" != "releases/$release" ] || {
		echo "neo update: $release is the release that is running" >&2
		return 3
	}
	copy="$NEO_UPDATE_STATE/backups/pre-update-$release.db"
	if [ "$with_db" = with-db ] && { [ -L "$copy" ] || [ ! -f "$copy" ]; }; then
		echo "neo update: there is no database copy for $release (--with-db needs $copy)" >&2
		return 3
	fi
	if systemctl is-active --quiet neo-update.service; then
		echo "neo update: an update or rollback is already running" >&2
		return 3
	fi
	run_id="$(new_run_id)"
	[[ "$run_id" =~ $NEO_UPDATE_RUN_ID_RE ]] || {
		echo "neo update: could not make a run id" >&2
		return 1
	}
	UPDATE_RESTORE_DB=false
	if [ "$with_db" = with-db ]; then
		UPDATE_RESTORE_DB=true
		echo "Putting the database copy back signs everybody out, ends API tokens and switches guests off. Each browser then has to be approved again here, on the server."
	fi
	update_status "$run_id" rollback starting - "$release" -
	systemd-run --no-ask-password --quiet --unit=neo-update "--description=neod rollback to $release" --collect --no-block \
		"--property=StandardOutput=file:$NEO_UPDATE_ROOT/install.log" --property=StandardError=inherit \
		-- "$HERE/rollback.sh" "$run_id" "$release" "$with_db" || {
		update_status "$run_id" rollback failed - "$release" "The unit could not be started"
		echo "neo update: the rollback could not be started" >&2
		return 1
	}
	echo "Rolling back to $release ($with_db). Follow it with: tail -f $NEO_UPDATE_ROOT/install.log"
}

main() {
	# `neo update ...` is root's: as another user the command is refused before anything is read
	[ "$(id -u)" -eq 0 ] || {
		echo "neo update: run this with sudo" >&2
		return 1
	}
	case "${1:-}" in
	rollback)
		shift
		cmd_rollback "$@"
		;;
	keys)
		shift
		cmd_keys "$@"
		;;
	*)
		usage
		;;
	esac
}

main "$@"
exit $?
