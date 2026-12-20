#!/usr/bin/env bash
# Item 8: domstats fields for CPU, memory, disk and network metrics, for running and inactive domains.
. "$(dirname "$0")/lib.sh"

d=s8stats
nuke "$d" s8off
rm -f "$work/$d".* "$work/s8off".*

item "08 inactive domain"
domxml s8off qcow2
virsh define "$work/s8off.xml" >/dev/null
step virsh domstats s8off
step virsh domstats --list-inactive
step virsh domstats --list-persistent --state
step virsh domblkinfo s8off vda
step virsh dominfo s8off

item "08 running guest"
bootguest "$d"
sleep 2
gsh "$d" 'ip link set eth0 up' 'udhcpc -i eth0 -q -n' 'dd if=/dev/zero of=/tmp/x bs=1M count=8 2>&1 | tail -1; sync' 'cat /sys/class/virtio-ports/*/name; lsmod | grep -E "balloon|virtio"' '(while :; do :; done &)'
sleep 6
step virsh domstate "$d" --reason
step virsh domstats "$d"
step virsh dominfo "$d"
step virsh dommemstat "$d"
step virsh domblkinfo "$d" vda
step virsh domblkstat "$d" vda
step virsh domifstat "$d" "$(virsh domiflist "$d" | awk '/network/{print $1}')"
step virsh cpu-stats "$d" --total

item "08 selected groups, as a driver would ask for them"
step virsh domstats "$d" --state --cpu-total --balloon --interface --block --nowait
step virsh domstats "$d" --vcpu
step virsh domstats "$d" --block --backing
step virsh domstats --state --cpu-total --balloon --interface --block --nowait

item "08 CPU usage from two samples, 5s apart (cpu.time is cumulative nanoseconds, summed over vCPUs)"
virsh domstats "$d" --cpu-total --balloon >"$work/s1.txt"
sleep 5
virsh domstats "$d" --cpu-total --balloon >"$work/s2.txt"
cat "$work/s1.txt" "$work/s2.txt"
t1="$(awk -F= '/cpu.time/{print $2}' "$work/s1.txt")"
t2="$(awk -F= '/cpu.time/{print $2}' "$work/s2.txt")"
echo "cpu.time delta ns: $((t2 - t1)) over 5s with 2 vCPUs: $(( (t2 - t1) * 100 / (5 * 2 * 1000000000) ))% of capacity"

item "08 host capacity"
step virsh nodeinfo
step virsh nodememstats
step virsh nodecpustats --percent
nuke "$d" s8off
rm -f "$work/s1.txt" "$work/s2.txt"
