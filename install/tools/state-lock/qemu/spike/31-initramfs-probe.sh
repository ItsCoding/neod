#!/bin/sh
# Spike: runs INSIDE the unlock environment (busybox ash) through dropbear. Prints what S1/S2/S3/S5/S9/S10 need.
echo "=== uptime: $(cut -d' ' -f1 /proc/uptime)s"
echo "=== shell/passwd"
echo "SHELL=$SHELL HOME=$HOME PATH=$PATH"
cat /etc/passwd
echo "=== meminfo"
grep -E '^(MemTotal|MemFree|MemAvailable|Cached|Shmem|Buffers|Slab):' /proc/meminfo
echo "=== df of the initramfs"
df -m / /run 2>&1
echo "=== processes (RSS kB)"
for p in /proc/[0-9]*; do
	n=$(sed -n 's/^Name:\t//p' "$p/status" 2>/dev/null)
	r=$(sed -n 's/^VmRSS:\t *\([0-9]*\) kB/\1/p' "$p/status" 2>/dev/null)
	u=$(sed -n 's/^Uid:\t\([0-9]*\).*/\1/p' "$p/status" 2>/dev/null)
	[ -n "$r" ] && echo "${p#/proc/} $n uid=$u rss=${r}kB"
done
echo "=== network"
ip -4 addr show 2>&1 | grep -E '^[0-9]|inet '
ip route 2>&1
echo "--- resolv.conf:"; cat /etc/resolv.conf 2>&1
echo "--- hosts:"; cat /etc/hosts 2>&1
ls /run/net-* 2>&1
cat /run/net-*.conf 2>&1 | head -20
echo "=== /run/neo-preboot"
ls -la /run/neo-preboot /run/neo-preboot/ts 2>&1
echo "--- spike.log:"; cat /run/neo-preboot/spike.log 2>&1
echo "--- tailscaled.log (tail):"; tail -40 /run/neo-preboot/tailscaled.log 2>&1
echo "=== tailscale status"
tailscale --socket=/run/neo-preboot/ts/sock status 2>&1 | head
tailscale --socket=/run/neo-preboot/ts/sock ip -4 2>&1
tailscale --socket=/run/neo-preboot/ts/sock netcheck 2>&1 | head -12
echo "=== firewall tools present?"
ls /usr/sbin/iptables /usr/sbin/nft /sbin/iptables /usr/sbin/ip6tables 2>&1
echo "=== listening sockets"
cat /proc/net/tcp | awk 'NR>1 && $4=="0A" { print $2 }'
echo "=== modules loaded"
cut -d' ' -f1 /proc/modules | tr '\n' ' '
echo
echo "=== dropbear"
ps | grep -i dropbear | grep -v grep
ls -la /root /root/.ssh 2>&1
cat /etc/dropbear/dropbear.conf 2>&1 | grep -v '^#' | grep .
echo "=== cryptroot leftovers"
ls /cryptroot 2>&1; cat /cryptroot/crypttab 2>&1 | head; ls /conf/conf.d 2>&1; cat /conf/conf.d/cryptroot 2>&1 | head
echo "=== mapper"
ls -la /dev/mapper /dev/disk/by-partuuid 2>&1
echo "=== cmdline"
cat /proc/cmdline
