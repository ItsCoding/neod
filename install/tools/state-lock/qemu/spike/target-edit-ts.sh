#!/bin/bash
# runs with M=/mnt/t (through 23-with-target.sh): (1) netfilter-mode=off in the unlock node's prefs (S2: silences "router config failed"), (2) dnsmasq runs as root
# (the initramfs has no user "nobody"), (3) the /etc/passwd line for nobody is NOT needed then.
set -x
st="$M/etc/neo/preboot/ts-unlock/tailscaled.state"
cp -p "$st" /var/tmp/unlock.state
pkill -f 'tailscaled --state=/var/tmp/unlock.state' || true
nohup env TS_NO_LOGS_NO_SUPPORT=true /usr/sbin/tailscaled --state=/var/tmp/unlock.state --socket=/run/ts-unlock2.sock --tun=userspace-networking --port=0 >/var/tmp/ts-unlock2.log 2>&1 &
sleep 5
tailscale --socket=/run/ts-unlock2.sock set --netfilter-mode=off
sleep 2
tailscale --socket=/run/ts-unlock2.sock debug prefs | grep -iE 'netfilter|Hostname|AdvertiseRoutes|RouteAll|ShieldsUp' 
pkill -f 'tailscaled --state=/var/tmp/unlock.state' || true
sleep 2
cp -p /var/tmp/unlock.state "$st"
ls -la "$st"
printf 'user=root\n' >>"$M/etc/neo/preboot/dnsmasq.conf"
cat "$M/etc/neo/preboot/dnsmasq.conf"
