#!/usr/bin/env bash
# Pure renderer for NetworkManager: prints the nmcli argument lines (one command per line, words separated by single
# spaces) that move NIC into a bridge br0 with the NIC's MAC. apply.sh runs them one by one; nothing here touches the host.
# br0 activates its port by itself (connection.autoconnect-slaves) and the port is brought up explicitly as well, so NM
# never leaves an empty bridge behind while the old profile still holds the NIC. The old profile is handled by apply.sh
# (it is addressed by UUID there, never by a name that could look like an option).
#   render-nm.sh NIC MAC auto
#   render-nm.sh NIC MAC manual ADDRESS/PREFIX [GATEWAY [DNS[,DNS...]]]
set -euo pipefail

nic="${1:-}"
mac="${2:-}"
method="${3:-}"
address="${4:-}"
gateway="${5:-}"
dns="${6:-}"

[[ "$nic" =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$ ]] || { echo "invalid interface name" >&2; exit 2; }
[[ "$mac" =~ ^([0-9a-f]{2}:){5}[0-9a-f]{2}$ ]] || { echo "invalid MAC address" >&2; exit 2; }
ipv4='[0-9]{1,3}(\.[0-9]{1,3}){3}'

line="connection add type bridge ifname br0 con-name br0 bridge.stp no bridge.mac-address $mac connection.autoconnect-slaves yes"
case "$method" in
auto) line+=" ipv4.method auto" ;;
manual)
	[[ "$address" =~ ^$ipv4/[0-9]{1,2}$ ]] || { echo "invalid address" >&2; exit 2; }
	line+=" ipv4.method manual ipv4.addresses $address"
	if [ -n "$gateway" ]; then
		[[ "$gateway" =~ ^$ipv4$ ]] || { echo "invalid gateway" >&2; exit 2; }
		line+=" ipv4.gateway $gateway"
	fi
	if [ -n "$dns" ]; then
		[[ "$dns" =~ ^$ipv4(,$ipv4)*$ ]] || { echo "invalid dns" >&2; exit 2; }
		line+=" ipv4.dns $dns"
	fi
	;;
*) echo "method must be auto or manual" >&2; exit 2 ;;
esac

printf '%s\n' "$line"
printf '%s\n' "connection add type bridge-slave ifname $nic master br0 con-name br0-port"
printf '%s\n' "connection up br0"
printf '%s\n' "connection up br0-port"
