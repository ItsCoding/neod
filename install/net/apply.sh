#!/usr/bin/env bash
# Runs detached (transient unit neo-net-apply.service), so it survives the ssh session dropping when the address moves.
#   apply.sh STACK BACKUP_DIR NEW_FILE
# STACK ifupdown: NEW_FILE is the new /etc/network/interfaces. STACK networkmanager: NEW_FILE has nmcli argument lines.
# If a step fails the old configuration is restored at once (rollback.sh); the rollback timer is the backstop.
set -euo pipefail

# Every word of a tool's output that this script compares ("running", the device states) is translated by nmcli into the
# language of the system. The apply unit gets the locale of /etc/locale.conf from systemd, so it reads the tools in C.
export LC_ALL=C

stack="${1:?stack}"
backup="${2:?backup dir}"
new="${3:?new file}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
state="$(dirname "$backup")"

on_error() {
	echo "neo-net: applying the bridge failed, restoring the old configuration" >&2
	# A step that fails because the timer's rollback came first is "not confirmed", not "applying failed".
	[ -e "$backup/rolled-back" ] || touch "$backup/apply-failed"
	"$here/rollback.sh" "$backup" || true
	exit 1
}
# Set before anything is read or changed: a unit that ends with neither `applied` nor a rollback is a change that is not
# proven (neo-net-confirm refuses it), so every failure from here on goes through the rollback.
trap on_error ERR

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
		on_error
	}
	# What br0 must have to count as up: a static profile's own address; for DHCP any IPv4 address, unless the NIC had none
	# before the change (an IPv6-only network must not be rolled back for an address it never had: the stage saved HAD_IPV4
	# before it touched anything).
	want_ip=
	while IFS= read -r line; do
		if [[ "$line" == *" ipv4.method manual ipv4.addresses "* ]]; then
			want_ip="${line#* ipv4.addresses }"
			want_ip="${want_ip%%[ /]*}"
		fi
	done <"$new"
	nmcli connection modify uuid "$PROFILE_UUID" connection.autoconnect no
	# Every step is bounded (--wait): a stuck activation ends in the rollback below, not in a hang past the timer.
	while IFS= read -r line; do
		[ -n "$line" ] || continue
		read -ra args <<<"$line"
		nmcli --wait 45 "${args[@]}"
	done <"$new"
	# `connection up` returns while br0 still goes through its IP configuration ("activating"): the bridge is not up until
	# NetworkManager says so for br0 and its port, the NIC really is a port of br0, and br0 has its address. Bounded like the
	# ifupdown wait: a bridge that does not get there ends in the rollback (the timer's rollback may come first, then there
	# is nothing left to wait for).
	# nmcli translates the word it prints ("running"): LC_ALL=C (top of the script) is what makes it this one.
	nm_running() { [ "$(nmcli -t -g RUNNING general 2>/dev/null)" = running ]; }
	nm_connected() { [[ "$(nmcli -t -g GENERAL.STATE device show "$1" 2>/dev/null)" == 100* ]]; }
	# Says in nm_why what is missing. "NetworkManager is not reachable" (restarting, crashed) is another thing than "not
	# connected": the owner has to look at NetworkManager, not at the switch.
	nm_check() {
		local out re
		nm_why=
		if ! nm_running; then
			nm_why="NetworkManager is not reachable"
			return 1
		fi
		nm_connected br0 || { nm_why="br0 is not connected in NetworkManager"; return 1; }
		nm_connected "$NIC" || { nm_why="$NIC is not connected in NetworkManager"; return 1; }
		out="$(ip -o link show dev "$NIC" 2>/dev/null || true)"
		re=' master br0( |$)'
		[[ "$out" =~ $re ]] || { nm_why="$NIC is not a port of br0"; return 1; }
		out="$(ip -4 -o addr show dev br0 scope global 2>/dev/null || true)"
		if [ -n "$want_ip" ]; then
			[[ "$out" == *" inet $want_ip/"* ]] || { nm_why="br0 does not have its address $want_ip"; return 1; }
		elif [ "${HAD_IPV4:-yes}" = yes ] && [ -z "$out" ]; then
			nm_why="br0 has no IPv4 address"
			return 1
		fi
		return 0
	}
	# How long br0 may take after the last step. NetworkManager's own DHCP timeout is 45 s and `connection up br0` has
	# waited for it already, so a lease that is slower than that is still welcome here: a working change must not be undone
	# for a slow DHCP server or a switch port that takes its time (spanning tree). The apply unit is covered by the stage's
	# timer, net_apply_budget (300 s) in 70-network.sh: the four `--wait 45` steps use 180 s of it at most, this wait 90 s,
	# which leaves 30 s for the modify step and the rollback itself. tests/unit-scripts/net-apply.test.ts checks that the
	# numbers still add up.
	nm_up_wait=90
	net_wait=0
	nm_why=
	while ! nm_check; do
		[ ! -e "$backup/rolled-back" ] || exit 1
		if [ "$net_wait" -ge "$nm_up_wait" ]; then
			echo "neo-net: br0 is not up $nm_up_wait s after the last step: $nm_why" >&2
			printf '%s\n' "$nm_why" >"$backup/apply-failed"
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
# It is written under the lock a rollback holds for its whole run, so never once a rollback has begun (the rollback either
# finished, then there is nothing to confirm, or this waits for it). The confirm window starts here, not when the change was
# armed (a slow DHCP lease must not use it up): the whole window is armed as neo-net-rollback, and only then is the apply
# phase's timer (neo-net-rollback-budget, armed by the stage) stopped: there is no moment without a timer. `applied` comes
# last, it says that all of this worked. Errexit is off inside a function that is called in `||` context, so every step
# says itself that it failed (exit 3 for the timer, exit 5 for the rest); the caller rolls back for each of them.
mark_applied() {
	(
		flock 9 || exit 5
		{ [ -e "$state/pending" ] && [ ! -e "$backup/rolled-back" ]; } || exit 4
		window="${CONFIRM_SECONDS:-}"
		if [[ "$window" =~ ^[0-9]+$ ]]; then
			systemctl reset-failed neo-net-rollback.service neo-net-rollback.timer 2>/dev/null || true
			systemd-run --quiet --unit=neo-net-rollback --on-active="${window}s" --timer-property=AccuracySec=1s \
				--collect "$here/rollback.sh" "$backup" || exit 3
			# The old timer's service may wait for this lock already (it fired a moment ago): stopped too, or it would roll
			# back a change that is up as soon as the lock is free.
			systemctl stop neo-net-rollback-budget.timer neo-net-rollback-budget.service 2>/dev/null || true
			printf '%s\n%s\n' "$backup" "$(($(date +%s) + window))" >"$state/pending.new" || exit 5
			chmod 0600 "$state/pending.new" || exit 5
			mv -f "$state/pending.new" "$state/pending" || exit 5
		fi
		touch "$backup/applied" || exit 5
	) 9>"$state/lock"
}
marked=0
mark_applied || marked=$?
case "$marked" in
0) ;;
4) exit 1 ;; # rolled back (or confirmed away) first: nothing is up to be confirmed
*)
	echo "neo-net: could not arm the rollback timer again after the change" >&2
	on_error
	;;
esac
echo "neo-net: bridge br0 is up; waiting for neo-net-confirm"
