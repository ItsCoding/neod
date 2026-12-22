#!/usr/bin/env bash
# Pure renderer: /etc/network/interfaces on stdin, the new file on stdout. Nothing on the host is read or changed.
#   render-ifupdown.sh NIC MAC < interfaces > interfaces.new
# The NIC's `auto`/`allow-hotplug` line goes, its `iface NIC inet dhcp|static` stanza becomes `iface NIC inet manual`,
# and a bridge stanza `br0` (port NIC, hardware address MAC, the NIC's options) follows it. Every other line stays
# byte for byte.
#
# IPv6: a `iface NIC inet6 auto` stanza (what Debian's own installer writes on a LAN with IPv6) moves to
# `iface br0 inet6 auto`, always after the IPv4 stanza of br0 (the bridge is created by that one), whatever the order in the
# old file was. A plain `inet6 manual` stanza moves the same way. Options moved: `privext` and `accept_ra` (0, 1 or 2), which
# ifupdown applies to the interface that carries the address. The card takes no address then: it is a port of br0, whose
# frames go to the bridge and not to the card's own IPv6 stack (no router advertisement reaches it), and the ifupdown hook
# of bridge-utils sets `addrgenmode none` on a port (no link-local address either). That mode stays on the card after it
# left the bridge: rollback.sh puts it back.
# What it does not move (exit 3 with the reason on stderr): other IPv4 methods, IPv4 options it does not know, `inet6 dhcp`
# and `inet6 static` (a DHCPv6 client and a fixed IPv6 address are another change than "the same address, on the bridge"),
# the inet6 options `dhcp`, `request_prefix`, `ll-attempts`, `ll-interval` and every other option, a stanza twice.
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
	inet_done = 1
}
function emit6(   i) {
	print "iface br0 inet6 " method6
	for (i = 1; i <= nopt6; i++) print "\t" opt6[i]
	emitted6 = 1
}
# The end of the stanza of the NIC that was being read. The IPv6 stanza of br0 comes after the IPv4 one in any case.
function end_stanza() {
	if (in_stanza == "inet") {
		flush_bridge()
		if (got6 && !emitted6) emit6()
	} else if (in_stanza == "inet6") {
		got6 = 1
		if (inet_done) emit6()
	}
	in_stanza = ""
}
function movable6(key, val, nw) {
	if (method6 == "manual") fail("the inet6 stanza of " nic " is manual and has the option \"" key "\", which neod does not move to the bridge")
	if (key != "privext" && key != "accept_ra") fail("the inet6 stanza of " nic " has the option \"" key "\", which neod does not move to the bridge (it moves privext and accept_ra)")
	if (nw != 2 || val !~ /^[0-2]$/) fail("the inet6 option \"" key "\" of " nic " must be 0, 1 or 2")
}
# Blank and comment lines inside a stanza do not end it for ifupdown (its parser skips them), so they are held back until the next
# line says which it was: an option line of the stanza (the comments go with the stanza, the blank lines are dropped) or the next
# thing in the file (the stanza ends first, the held lines stay where they were).
function take_pending(   i, s) {
	for (i = 1; i <= npend; i++) {
		if (pend[i] ~ /^[ \t]*$/) continue
		s = substr(pend[i], match(pend[i], /[^ \t]/))
		if (in_stanza == "inet") opt[++nopt] = s
		else opt6[++nopt6] = s
	}
	npend = 0
}
function flush_pending(   i) {
	for (i = 1; i <= npend; i++) print pend[i]
	npend = 0
}
function process(line,   s, key, val, n, w, i, j, hit, rest, nw, ws) {
	if (in_stanza != "") {
		if (line ~ /^[ \t]*$/ || line ~ /^[ \t]*#/) {
			pend[++npend] = line
			return
		}
		if (line ~ /^[ \t]+[^ \t]/) {
			take_pending()
			s = substr(line, match(line, /[^ \t]/))
			if (in_stanza == "inet6") sub(/[ \t]+$/, "", s)
			key = s; sub(/[ \t].*$/, "", key)
			if (in_stanza == "inet") {
				if (key !~ movable) fail("the stanza of " nic " has the option \"" key "\", which neod does not move to the bridge")
				opt[++nopt] = s
			} else {
				nw = split(s, ws, /[ \t]+/)
				movable6(key, ws[2], nw)
				opt6[++nopt6] = ws[1] " " ws[2]
			}
			return
		}
		end_stanza()
		flush_pending()
	}
	if (line ~ /^[ \t]*mapping[ \t]/) {
		n = split(line, w, /[ \t]+/)
		for (i = 2; i <= n; i++) if (w[i] == nic) fail("a mapping stanza names " nic ", which neod does not move to the bridge")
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
			if (rest ~ /^(auto|allow-hotplug|allow-auto)$/) return
			print rest
			return
		}
	}
	if (line ~ /^[ \t]*iface[ \t]/) {
		n = split(line, w, /[ \t]+/)
		j = (w[1] == "") ? 2 : 1
		if (w[j + 1] == nic) {
			if (w[j + 2] == "inet6") {
				if (w[j + 3] == "dhcp") fail(nic " has an \"inet6 dhcp\" stanza (a DHCPv6 client), which neod does not move to the bridge")
				if (w[j + 3] == "static") fail(nic " has an \"inet6 static\" stanza (a fixed IPv6 address), which neod does not move to the bridge")
				if (w[j + 3] != "auto" && w[j + 3] != "manual") fail(nic " has an inet6 stanza \"" w[j + 3] "\", neod moves only inet6 auto and inet6 manual")
				if (found6) fail(nic " has more than one inet6 stanza")
				found6 = 1; in_stanza = "inet6"; method6 = w[j + 3]; nopt6 = 0
				return
			}
			if (w[j + 2] != "inet") fail("unexpected iface line for " nic)
			if (w[j + 3] != "dhcp" && w[j + 3] != "static") fail(nic " is configured \"" w[j + 3] "\", neod moves only dhcp and static setups")
			if (found) fail(nic " has more than one iface stanza")
			found = 1; in_stanza = "inet"; method = w[j + 3]; nopt = 0
			print "iface " nic " inet manual"
			return
		}
	}
	print line
}
BEGIN { movable = "^(address|netmask|broadcast|network|gateway|metric|hostname|mtu|dns-nameservers|dns-search|dns-domain)$" }
{ process($0) }
END {
	if (failed) exit 3
	if (in_stanza != "") end_stanza()
	flush_pending()
	if (!found) { print "no \"iface " nic " inet dhcp|static\" stanza in the file" > "/dev/stderr"; exit 3 }
}
'
