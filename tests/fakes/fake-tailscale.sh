#!/usr/bin/env bash
# A stand-in for the `tailscale` CLI in tests: prints a fixture for the read-only commands neo uses and refuses
# everything else (up, login, other `set` flags, ...), so a test can prove that neo never changes the owner's tailnet.
# The only change it accepts is `set --advertise-routes=<list>` (exit 0; the argument is written to $FAKE_TAILSCALE_SET_LOG).
# FAKE_TAILSCALE_STATE picks the fixture in tailscale/ next to this script: running (default), needs-login, stopped.
# Every call is appended to $FAKE_TAILSCALE_LOG when it is set.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
state="${FAKE_TAILSCALE_STATE:-running}"
case "$state" in
	running | needs-login | stopped) ;;
	*)
		echo "fake-tailscale: unknown state $state" >&2
		exit 2
		;;
esac
if [ -n "${FAKE_TAILSCALE_LOG:-}" ]; then
	printf '%s\n' "$*" >>"$FAKE_TAILSCALE_LOG"
fi

case "$*" in
	"status --json")
		cat "$here/tailscale/$state.json"
		;;
	"ip -4")
		[ "$state" = running ] || { echo "no current Tailscale IPs; state: $state" >&2; exit 1; }
		echo "100.64.0.7"
		;;
	"ip -6")
		[ "$state" = running ] || { echo "no current Tailscale IPs; state: $state" >&2; exit 1; }
		echo "fd7a:115c:a1e0::7"
		;;
	"debug prefs")
		[ "$state" = running ] || { echo "no current Tailscale prefs; state: $state" >&2; exit 1; }
		cat "$here/tailscale/prefs.json"
		;;
	"set --advertise-routes="*)
		# The one change the root helper makes (tailscale.routes.set): the argument goes to $FAKE_TAILSCALE_SET_LOG when set.
		if [ -n "${FAKE_TAILSCALE_SET_LOG:-}" ]; then
			printf '%s\n' "$2" >>"$FAKE_TAILSCALE_SET_LOG"
		fi
		;;
	"version")
		echo "1.78.1"
		;;
	*)
		echo "fake-tailscale: refused: $*" >&2
		exit 64
		;;
esac
