#!/usr/bin/env bash
# Runs detached (transient unit neo-net-apply.service), so it survives the ssh session dropping when the address moves.
#   apply.sh STACK BACKUP_DIR NEW_FILE
# STACK ifupdown: NEW_FILE is the new /etc/network/interfaces. STACK networkmanager: NEW_FILE has nmcli argument lines.
# If a step fails the old configuration is restored at once (rollback.sh); the rollback timer is the backstop.
set -euo pipefail

stack="${1:?stack}"
backup="${2:?backup dir}"
new="${3:?new file}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=/dev/null
. "$backup/meta"
# shellcheck source=/dev/null
. "$here/ifup-unit.sh"

# br0 has its address, and for a DHCP stanza a running client (the client is in neo-net-ifup, which stays up).
br0_ready() {
	[ -n "$(ip -4 -o addr show dev br0)" ] || return 1
	if grep -Eq '^[[:space:]]*iface[[:space:]]+br0[[:space:]]+inet[[:space:]]+dhcp([[:space:]]|$)' "$new"; then
		bash "$here/br0-dhcp.sh" client-running
	fi
}

on_error() {
	echo "neo-net: applying the bridge failed, restoring the old configuration" >&2
	touch "$backup/apply-failed"
	"$here/rollback.sh" "$backup" || true
	exit 1
}
trap on_error ERR

case "$stack" in
ifupdown)
	ifdown "$NIC"
	install -m 0644 -o root -g root "$new" /etc/network/interfaces
	# br0 comes up in its own unit (ifup-unit.sh), so its DHCP client outlives this one. A failing ifup fails this step.
	# (Called explicitly: a failing function does not fire the ERR trap here, without errtrace.)
	if ! ifup_unit br0; then
		on_error
	fi
	# The address can come a moment after ifup returns (or a client can still be starting): wait up to 30 s, and stop at
	# once when the unit is no longer active (a concurrent rollback stopped it).
	net_wait=0
	while ! br0_ready; do
		if [ "$net_wait" -ge 30 ] || ! systemctl is-active --quiet neo-net-ifup.service; then
			echo "neo-net: br0 has no IPv4 address (or no DHCP client, for a DHCP stanza) after ifup br0" >&2
			on_error
		fi
		net_wait=$((net_wait + 1))
		sleep 1
	done
	;;
networkmanager)
	# The old profile is addressed by its UUID (checked), never by a name. It stays active until br0-port takes the NIC
	# over, but it must not win at the next boot: autoconnect goes off now, and rollback.sh puts the saved value back.
	[[ "${PROFILE_UUID:-}" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || {
		echo "neo-net: the saved backup has no valid profile uuid" >&2
		exit 2
	}
	nmcli connection modify uuid "$PROFILE_UUID" connection.autoconnect no
	# Every step is bounded (--wait): a stuck activation ends in the rollback below, not in a hang past the timer.
	while IFS= read -r line; do
		[ -n "$line" ] || continue
		read -ra args <<<"$line"
		nmcli --wait 45 "${args[@]}"
	done <"$new"
	# `connection up` returns while br0 still goes through its IP configuration ("activating"): the bridge is not up until
	# NetworkManager says so for br0 and for its port. Bounded like the ifupdown wait: a bridge that does not get there
	# ends in the rollback (the timer's rollback may come first, then there is nothing left to wait for).
	nm_connected() { [[ "$(nmcli -t -g GENERAL.STATE device show "$1" 2>/dev/null)" == 100* ]]; }
	net_wait=0
	while ! { nm_connected br0 && nm_connected "$NIC"; }; do
		[ ! -e "$backup/rolled-back" ] || exit 1
		if [ "$net_wait" -ge 40 ]; then
			echo "neo-net: br0 and its port are not connected in NetworkManager 40 s after the last step" >&2
			on_error
		fi
		net_wait=$((net_wait + 1))
		sleep 1
	done
	;;
*)
	echo "unknown stack: $stack" >&2
	exit 2
	;;
esac
# What the installer and neo-net-confirm wait for: only now is br0 up, and only now may the owner be asked to confirm it.
touch "$backup/applied"
echo "neo-net: bridge br0 is up; waiting for neo-net-confirm"
