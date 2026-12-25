#!/bin/sh
# Spike S2: INSIDE the locked unlock environment. Does the router config failure ("socket: protocol not supported") matter, and which fix works?
S=/run/neo-preboot/ts/sock
echo "=== before: ip rule / table 52 / routes"
ip rule 2>&1
ip route show table 52 2>&1 | head -5
ip -6 rule 2>&1 | head -3
grep -c nf_tables /proc/modules; grep -E '^(nfnetlink|nf_tables) ' /proc/modules
echo "=== A: modprobe nf_tables (netlink only, no nft binary), then reconfigure by toggling a pref"
modprobe nf_tables 2>&1; modprobe nfnetlink 2>&1
grep -E '^(nfnetlink|nf_tables) ' /proc/modules
tailscale --socket=$S set --shields-up=true 2>&1; tailscale --socket=$S set --shields-up=false 2>&1
sleep 3
tail -6 /run/neo-preboot/tailscaled.log | cut -c1-200
tailscale --socket=$S status 2>&1 | tail -3
echo "--- rules/routes now:"
ip rule 2>&1
ip route show table 52 2>&1 | head -5
