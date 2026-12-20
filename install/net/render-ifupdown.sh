#!/usr/bin/env bash
# Pure renderer: /etc/network/interfaces on stdin, the new file on stdout. Nothing on the host is read or changed.
#   render-ifupdown.sh NIC MAC < interfaces > interfaces.new
# The NIC's `auto`/`allow-hotplug` line goes, its `iface NIC inet dhcp|static` stanza becomes `iface NIC inet manual`,
# and a bridge stanza `br0` (port NIC, hardware address MAC, the NIC's options) follows it. Every other line stays
# byte for byte. A stanza it cannot move safely (other method, options it does not know, an inet6 stanza) exits 3 with
# the reason on stderr.
set -euo pipefail

nic="${1:-}"
mac="${2:-}"
[[ "$nic" =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$ ]] || {
	echo "invalid interface name" >&2
	exit 2
}
[[ "$mac" =~ ^([0-9a-f]{2}:){5}[0-9a-f]{2}$ ]] || {
	echo "invalid MAC address" >&2
	exit 2
}

exec awk -v nic="$nic" -v mac="$mac" '
function fail(reason) {
	print reason > "/dev/stderr"
	failed = 1
	exit 3
}
function flush_bridge(   i) {
	print ""
	print "auto br0"
	print "iface br0 inet " method
	print "\tbridge_ports " nic
	print "\tbridge_stp off"
	print "\tbridge_fd 0"
	print "\thwaddress ether " mac
	for (i = 1; i <= nopt; i++) print "\t" opt[i]
	in_stanza = 0
}
BEGIN { movable = "^(address|netmask|broadcast|network|gateway|metric|hostname|mtu|dns-nameservers|dns-search|dns-domain)$" }
{
	line = $0
	if (in_stanza) {
		if (line ~ /^[ \t]+#/) { opt[++nopt] = substr(line, match(line, /[^ \t]/)); next }
		if (line ~ /^[ \t]+[^ \t]/) {
			s = substr(line, match(line, /[^ \t]/))
			key = s; sub(/[ \t].*$/, "", key)
			if (key !~ movable) fail("the stanza of " nic " has the option \"" key "\", which neod does not move to the bridge")
			opt[++nopt] = s
			next
		}
		flush_bridge()
	}
	if (line ~ /^[ \t]*(auto|allow-hotplug|allow-auto)[ \t]/) {
		n = split(line, w, /[ \t]+/)
		hit = 0; rest = ""
		for (i = 1; i <= n; i++) {
			if (w[i] == "") continue
			if (i > 1 && w[i] == nic) { hit = 1; continue }
			rest = rest (rest == "" ? "" : " ") w[i]
		}
		if (hit) {
			if (rest ~ /^(auto|allow-hotplug|allow-auto)$/) next
			print rest
			next
		}
	}
	if (line ~ /^[ \t]*iface[ \t]/) {
		n = split(line, w, /[ \t]+/)
		j = (w[1] == "") ? 2 : 1
		if (w[j + 1] == nic) {
			if (w[j + 2] == "inet6") fail(nic " has an inet6 stanza, which neod does not move to the bridge")
			if (w[j + 2] != "inet") fail("unexpected iface line for " nic)
			if (w[j + 3] != "dhcp" && w[j + 3] != "static") fail(nic " is configured \"" w[j + 3] "\", neod moves only dhcp and static setups")
			if (found) fail(nic " has more than one iface stanza")
			found = 1; in_stanza = 1; method = w[j + 3]; nopt = 0
			print "iface " nic " inet manual"
			next
		}
	}
	print line
}
END {
	if (failed) exit 3
	if (in_stanza) flush_bridge()
	if (!found) { print "no \"iface " nic " inet dhcp|static\" stanza in the file" > "/dev/stderr"; exit 3 }
}
'
