#!/usr/bin/env bash
# Pure check (verify.sh): does br0 have exactly one port of its own, and does that port carry br0's MAC address?
#
# A VM's tap (vnetN, tapN, ...) is a port of br0 too, while it runs. Taps are virtual devices (their sysfs path is under
# devices/virtual) and have their own MAC address, so they are not counted. Any other port counts: the NIC, and a
# dummy or veth stand-in in the test environment (those are virtual too, but carry br0's MAC).
#
# Usage: br0-port.sh [SYSROOT]     SYSROOT defaults to /sys. Exit 0 when the check holds, 1 when it does not.
# Nothing is changed.

set -u

sys="$(readlink -f "${1:-/sys}")" || exit 1
br="$sys/class/net/br0"

br_mac="$(cat "$br/address" 2>/dev/null)" || exit 1
[ -n "$br_mac" ] || exit 1

kept=()
for port in "$br"/brif/*; do
	[ -e "$port" ] || continue
	name="$(basename "$port")"
	dev="$sys/class/net/$name"
	mac="$(cat "$dev/address" 2>/dev/null)" || mac=""
	resolved="$(readlink -f "$dev")" || resolved=""
	case "$resolved" in
	"$sys/devices/virtual/"*)
		# A virtual port with another MAC than br0's is a VM tap: it does not count.
		[ "$mac" = "$br_mac" ] || continue
		;;
	esac
	kept+=("$name $mac")
done

[ "${#kept[@]}" -eq 1 ] || exit 1
[ "${kept[0]#* }" = "$br_mac" ] || exit 1
exit 0
