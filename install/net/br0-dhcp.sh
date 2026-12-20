#!/usr/bin/env bash
# Checks of a DHCP-addressed br0 for verify.sh and apply.sh. Reads only; changes nothing.
#   br0-dhcp.sh client-running [PROC]     exit 0 when a DHCP client serves br0 (dhcpcd, dhclient or udhcpc)
#   br0-dhcp.sh client-persistent [PROC]  exit 0 when every such client sits in a persistent unit (networking.service or
#                                         neo-net-ifup.service), and there is at least one; never neo-net-apply/-rollback
#   br0-dhcp.sh lease-half-left           exit 0 while br0's shortest DHCP lifetime has at least half left, or when there is
#                                         nothing to judge (no DHCP address, static, or no lease logged); exit 1 otherwise
# PROC is the proc filesystem (default /proc); the tests point it at a fake tree.
#
# Why: a DHCP client that is killed when its unit ends never renews its lease. The address stays until the lease runs
# out and is then gone, with no renewal. Less than half the lease left means nobody has renewed it (renewal is at T1).
set -u

cmd="${1:-}"
proc="${2:-/proc}"

# The pids of the DHCP clients that serve br0, one per line. A client names itself in its command line
# ("dhcpcd: [privileged proxy] br0 [ip4] [ip6]", "dhclient ... br0", "udhcpc ... -i br0"), so br0 is matched as a word.
br0_clients() {
	local dir comm args
	for dir in "$proc"/[0-9]*; do
		[ -r "$dir/comm" ] || continue
		comm="$(cat "$dir/comm" 2>/dev/null)" || continue
		case "$comm" in
		dhcpcd | dhclient | udhcpc) ;;
		*) continue ;;
		esac
		args="$(tr '\0' ' ' <"$dir/cmdline" 2>/dev/null)" || continue
		if [[ " $args " == *" br0 "* ]]; then
			echo "${dir##*/}"
		fi
	done
}

# The unit a process is in (cgroup v2: "0::/system.slice/<unit>"), or nothing.
unit_of() {
	sed -n 's/^0:://p' "$proc/$1/cgroup" 2>/dev/null | head -n 1 | sed 's|.*/||'
}

case "$cmd" in
client-running)
	[ -n "$(br0_clients)" ]
	;;
client-persistent)
	clients="$(br0_clients)"
	[ -n "$clients" ] || exit 1
	for pid in $clients; do
		case "$(unit_of "$pid")" in
		networking.service | neo-net-ifup.service) ;;
		*) exit 1 ;;
		esac
	done
	exit 0
	;;
lease-half-left)
	addr="$(ip -4 -o addr show dev br0 2>/dev/null)"
	# Only dynamic (DHCP) addresses are judged; a static address or none at all is not this check's business.
	remaining="$(printf '%s\n' "$addr" | grep ' dynamic ' | sed -n 's/.*valid_lft \([0-9][0-9]*\)sec.*/\1/p' | sort -n | head -n 1)"
	[ -n "$remaining" ] || exit 0
	# The lease length is the one dhcpcd logged last in this boot. A renewal is logged quietly, so the count is not reliable.
	total="$(journalctl -b -o cat --no-pager -g 'br0: leased' 2>/dev/null | sed -n 's/.* for \([0-9][0-9]*\) seconds.*/\1/p' | tail -n 1)"
	[ -n "$total" ] || exit 0
	# Renewal (T1) happens at half the lease and resets the lifetime to the full lease: less than half left means the
	# lease has not been renewed.
	[ $((remaining * 2)) -ge "$total" ]
	;;
*)
	echo "usage: br0-dhcp.sh client-running|client-persistent|lease-half-left [PROC]" >&2
	exit 2
	;;
esac
