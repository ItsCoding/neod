#!/bin/sh
S=/run/neo-preboot/ts/sock
echo "=== packet filter in the netmap of the unlock node"
tailscale --socket=$S debug netmap 2>&1 | grep -n -i -A12 'PacketFilter' | head -50
echo "=== self"
tailscale --socket=$S status --json 2>&1 | grep -E '"(Tags|HostName|TailscaleIPs|Online|ShieldsUp)"' | head
echo "=== tun counters"
cat /proc/net/dev | grep -E 'tailscale0|enp0s2'
echo "=== rp_filter"
cat /proc/sys/net/ipv4/conf/all/rp_filter /proc/sys/net/ipv4/conf/tailscale0/rp_filter 2>&1
echo "=== tcp counters (SYNs seen)"
grep -E '^Tcp:' /proc/net/snmp
