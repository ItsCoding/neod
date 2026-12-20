#!/usr/bin/env bash
# What the readable root needs before the first locked boot (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 3 and 7), made on the
# host that still runs normally, in phase 1 of the conversion. Run from the extracted release (install/tools/state-lock/), as root:
#
#   readable-root.sh prepare [--login NAME] [--wait-minutes N]
#       the group neo-unlock and /etc/neo/unlock-tls, the helper's drop-in, the ssh keys of the login user in /etc/ssh/authorized_keys/<name> with the
#       sshd drop-in, and the marker /etc/neo/unlock-cert.prepare: neo then gets Caddy's certificate for the panel name and copies it where the lock
#       page reads it (a few minutes: a DNS challenge). Waits for the copy, then runs the lockout check.
#   readable-root.sh check
#       the lockout check of install/lib.sh (state_lock_lockout_problems) and nothing else; exit 0 only when ssh and the lock page would work at
#       the first locked boot.
#
# Nothing here moves state or changes a unit that starts at boot: a host that is never converted is not harmed by it (the group, two empty folders,
# a drop-in that only widens ReadWritePaths of the helper, a key copy, one sshd line, one marker). The files are the same ones stage 58 installs
# once the lock is configured; stage 58 finds them in place and changes nothing (MUST-PROVE items 18 and 95).
set -euo pipefail

TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
# shellcheck source-path=SCRIPTDIR
. "$TOOLS/common.sh"
INSTALL="$(cd "$TOOLS/../.." && pwd)"
# install/lib.sh reads $HERE/state-lock/... (the folder of install.sh)
# shellcheck disable=SC2034
HERE="$INSTALL"
# shellcheck source=/dev/null
. "$INSTALL/lib.sh"
export NEO_STATE_LOCK_ROOT="${NEO_CONV_ROOT:-}"
ROOT="${NEO_CONV_ROOT:-}"
NEO_ENV_FILE="$ROOT$NEO_ENV_FILE"
MARKER=/etc/neo/unlock-cert.prepare

login_user() { # arg
	local login="$1"
	[ -n "$login" ] || login="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER 2>/dev/null || true)"
	[[ "$login" =~ ^[a-z_][a-z0-9_.-]*$ ]] || conv_die "no valid login user: pass --login NAME (NEO_LOGIN_USER is not in $NEO_ENV_FILE)"
	printf '%s' "$login"
}

prepare_group_and_dirs() {
	getent group "$NEO_STATE_LOCK_GROUP" >/dev/null || groupadd --system "$NEO_STATE_LOCK_GROUP"
	install -d -m 0750 -o root -g "$NEO_STATE_LOCK_GROUP" "$ROOT$NEO_UNLOCK_TLS_DIR"
	local dir="$ROOT$NEO_SYSTEMD_DIR/neo-helper.service.d"
	if ! cmp -s "$INSTALL/state-lock/helper-dropin.conf" "$dir/60-neo-state-paths.conf"; then
		install -d -m 0755 -o root -g root "$dir"
		install -m 0644 -o root -g root "$INSTALL/state-lock/helper-dropin.conf" "$dir/60-neo-state-paths.conf"
		systemctl daemon-reload
		systemctl try-restart neo-helper.service || conv_warn "neo-helper could not be restarted; the drop-in applies at its next start"
	fi
}

prepare_marker() {
	if [ ! -e "$ROOT$MARKER" ]; then
		install -d -m 0755 -o root -g root "$ROOT$NEO_ETC"
		printf 'neo should copy the lock page certificate (install/tools/state-lock/readable-root.sh)\n' >"$ROOT$MARKER"
		chmod 0644 "$ROOT$MARKER"
		conv_say "restarting neo once, so that it asks Caddy for the panel name's certificate"
		systemctl restart neo.service || conv_warn "neo could not be restarted; restart it by hand so that it reads $MARKER"
	fi
}

# The login user's keys on the readable root, as stage 58 does it (the same copy, filter and drop-in; an existing file stays).
prepare_ssh_keys() { # login
	local login="$1" home keys_src keys_dst keys want file old
	home="$(getent passwd "$login" | cut -d: -f6)"
	keys_src="$home/.ssh/authorized_keys"
	keys_dst="$ROOT$NEO_SSH_AUTH_DIR/$login"
	if [ -e "$keys_dst" ]; then
		conv_note "$NEO_SSH_AUTH_DIR/$login exists and stays as it is"
	elif [ -f "$keys_src" ]; then
		keys="$(grep -vF -- "$NEO_KEY_COMMENT" "$keys_src" | grep -Ev '^[[:space:]]*$' || true)"
		[ -n "$keys" ] || conv_die "$keys_src holds no key of yours (only neo's): add your public key there first, or ssh will not work while the host is locked"
		install -d -m 0755 -o root -g root "$ROOT$NEO_SSH_AUTH_DIR"
		printf '%s\n' "$keys" >"$keys_dst.tmp"
		chmod 0644 "$keys_dst.tmp"
		mv -f "$keys_dst.tmp" "$keys_dst"
		conv_say "copied the ssh keys of $login to $NEO_SSH_AUTH_DIR/$login"
	else
		conv_die "$keys_src does not exist: there is no key for ssh while the host is locked"
	fi
	want="AuthorizedKeysFile $NEO_SSH_AUTH_DIR/%u .ssh/authorized_keys"
	file="$ROOT$NEO_SSHD_DROPIN"
	if [ "$(cat "$file" 2>/dev/null || true)" != "$want" ]; then
		old=
		[ ! -e "$file" ] || old="$(cat "$file")"
		install -d -m 0755 -o root -g root "$(dirname "$file")"
		printf '%s\n' "$want" >"$file"
		chmod 0644 "$file"
		if sshd -t >/dev/null 2>&1; then
			systemctl reload ssh.service || conv_warn "sshd could not be reloaded; the new AuthorizedKeysFile applies at its next start"
		else
			conv_warn "sshd -t failed with $NEO_SSHD_DROPIN, so the drop-in is taken back"
			if [ -n "$old" ]; then printf '%s\n' "$old" >"$file"; else rm -f "$file"; fi
			return 1
		fi
	fi
}

wait_for_certificate() { # minutes
	local minutes="$1" waited=0 cert="$ROOT$NEO_UNLOCK_TLS_DIR/cert.pem" key="$ROOT$NEO_UNLOCK_TLS_DIR/key.pem"
	while [ ! -s "$cert" ] || [ ! -s "$key" ]; do
		if [ "$waited" -ge "$((minutes * 60))" ]; then
			conv_warn "no certificate copy in $NEO_UNLOCK_TLS_DIR after $minutes minutes (Caddy needs the panel name and a DNS challenge). Look at: journalctl -u neo -u neo-caddy; run this again when the gateway has a name."
			return 1
		fi
		sleep "${NEO_CONV_POLL_SECONDS:-10}"
		waited=$((waited + ${NEO_CONV_POLL_SECONDS:-10}))
	done
	conv_say "the lock page's certificate is in place"
}

check() {
	local problems
	problems="$(state_lock_lockout_problems || true)"
	if [ -n "$problems" ]; then
		printf 'the host would be hard to reach after the first locked boot:\n%s\n' "$problems" >&2
		return 1
	fi
	conv_say "the lockout check passes: ssh keys, sshd and the lock page's certificate are in place"
}

main() {
	local cmd="${1:-}" login="" wait_min=20
	shift || true
	while [ $# -gt 0 ]; do
		case "$1" in
		--login) login="${2:-}"; shift 2 ;;
		--wait-minutes) wait_min="${2:-}"; shift 2 ;;
		*) conv_die "unknown argument: $1" ;;
		esac
	done
	[[ "$wait_min" =~ ^[0-9]+$ ]] || conv_die "--wait-minutes must be a number"
	conv_require_linux_root
	case "$cmd" in
	prepare)
		login="$(login_user "$login")"
		# shellcheck disable=SC2034 # read by state_lock_lockout_problems in install/lib.sh
		LOGIN_USER="$login"
		prepare_group_and_dirs
		prepare_ssh_keys "$login"
		prepare_marker
		wait_for_certificate "$wait_min" || return 1
		check
		;;
	check)
		login="$(login_user "$login")"
		# shellcheck disable=SC2034 # read by state_lock_lockout_problems in install/lib.sh
		LOGIN_USER="$login"
		check
		;;
	*) conv_die "usage: readable-root.sh prepare|check [--login NAME]" ;;
	esac
}

# an exit 0 that main did not reach the end for is an error (review 11, I3: bash 3.2 and set -u)
trap conv_exit_guard EXIT
main "$@"
conv_done
