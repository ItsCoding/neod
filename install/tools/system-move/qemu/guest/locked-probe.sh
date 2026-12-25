#!/bin/sh
# Runs INSIDE the unlock environment (the initramfs, busybox ash), through `ssh -p 2222 root@HOST shell < locked-probe.sh`. Prints "PROBE key value" lines:
# the memory the environment uses while it waits (MemTotal - MemAvailable, the figure of the 512 MiB gate), the processes and their users (the lock page
# runs as 65534), the listeners, the files of the allow-list that matter, and the size of the image that was booted.
mt=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)
ma=$(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo)
echo "PROBE memtotal_kib $mt"
echo "PROBE memavailable_kib $ma"
echo "PROBE mem_used_mib $(( (mt - ma) / 1024 ))"
echo "PROBE cached_mib $(( $(awk '/^Cached:/ { print $2 }' /proc/meminfo) / 1024 ))"
echo "PROBE cmdline $(cat /proc/cmdline)"
echo "PROBE uname $(uname -r)"
ps w 2>/dev/null | awk '{ $1 = $1; print "PROBE ps " $0 }' | head -n 60
for pid in $(ls /proc | grep -E '^[0-9]+$'); do
	[ -r /proc/$pid/status ] || continue
	name=$(awk '/^Name:/ { print $2 }' /proc/$pid/status)
	uid=$(awk '/^Uid:/ { print $2 }' /proc/$pid/status)
	case "$name" in node | dropbear | tailscaled | dnsmasq | sh) echo "PROBE proc $name uid=$uid pid=$pid" ;; esac
done
if command -v netstat >/dev/null 2>&1; then netstat -ltn 2>/dev/null | awk '{ print "PROBE listen " $0 }'; fi
echo "PROBE neo-preboot $(ls /neo-preboot 2>/dev/null | tr '\n' ' ')"
echo "PROBE run-neo-preboot $(ls -l /run/neo-preboot 2>/dev/null | awk 'NR > 1 { print $1 ":" $9 }' | tr '\n' ' ')"
echo "PROBE net $(ip -o -4 addr show 2>/dev/null | awk '{ print $2 "=" $4 }' | tr '\n' ' ')"
echo "PROBE modules $(awk '{ print $1 }' /proc/modules | tr '\n' ' ')"
echo "PROBE done"
exit 0
