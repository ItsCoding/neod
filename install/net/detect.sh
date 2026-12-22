#!/usr/bin/env bash
# Which network stack manages NIC? Prints "ifupdown", "networkmanager" or "unsupported" on the first line; for
# "unsupported" the second line is the reason. Reads only; changes nothing.
#   detect.sh NIC
set -euo pipefail

# nmcli prints the device state ("connected") in the language of the system: this script compares that word.
export LC_ALL=C

nic="${1:-}"
[[ "$nic" =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$ ]] || { printf 'unsupported\ninvalid interface name\n'; exit 0; }

# ifupdown: the file exists, networking.service is enabled and the file has a stanza for the NIC.
if [ -f /etc/network/interfaces ] && systemctl is-enabled --quiet networking.service 2>/dev/null; then
	if grep -Eq "^[[:space:]]*iface[[:space:]]+${nic}[[:space:]]+inet[[:space:]]+(dhcp|static)([[:space:]]|$)" /etc/network/interfaces; then
		echo ifupdown
		exit 0
	fi
	stanza_reason="/etc/network/interfaces has no \"iface $nic inet dhcp|static\" stanza"
else
	stanza_reason="ifupdown is not in use"
fi

# NetworkManager: running, and the NIC is connected through it.
if systemctl is-active --quiet NetworkManager.service 2>/dev/null; then
	if grep -qx "${nic}:connected" <(nmcli -t -f DEVICE,STATE device 2>/dev/null); then
		echo networkmanager
		exit 0
	fi
	printf 'unsupported\nNetworkManager does not have %s connected\n' "$nic"
	exit 0
fi

# Anything else (systemd-networkd, netplan, no stanza).
printf 'unsupported\n%s, and NetworkManager is not running\n' "$stanza_reason"
