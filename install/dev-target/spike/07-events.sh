#!/usr/bin/env bash
# Item 7: `virsh event --all` stream format, as a driver would consume it, and how it behaves over a libvirtd restart.
. "$(dirname "$0")/lib.sh"

d=s7ev
ev="$work/events.txt"

item "07 virsh event help and event names"
stepsh 'virsh help event | head -30'
stepsh 'virsh event --list | tr "\n" " "'

nuke "$d"
rm -f "$work/$d".* "$ev"
rm -rf /run/neo-vnc
install -d -o libvirt-qemu -g libvirt-qemu -m 0755 /run/neo-vnc
domxml "$d" qcow2 "<memballoon model='virtio'><stats period='2'/></memballoon>" "<graphics type='vnc' socket='/run/neo-vnc/$d.sock'/>"

item "07 lifecycle and device events (timestamped, all events, one stream)"
virsh event --all --loop --timestamp >"$ev" 2>&1 &
evpid=$!
sleep 1
act() {
	printf '\n$ %s\n' "$*"
	"$@" 2>&1 | head -3
	sleep 2
}
qemu-img create -q -f raw "$work/$d.hot.img" 8M
act virsh define "$work/$d.xml"
act virsh start "$d"
sleep 6
act virsh suspend "$d"
act virsh resume "$d"
act virsh snapshot-create-as "$d" e1 --disk-only --atomic --diskspec "vda,snapshot=external,file=$work/$d.e1.qcow2" --diskspec sda,snapshot=no
act virsh blockresize "$d" vda 128M
act virsh blockcommit "$d" vda --active --pivot
act virsh change-media "$d" sda --eject --force
act virsh change-media "$d" sda "$work/alpine.iso" --insert --force
act virsh attach-disk "$d" "$work/$d.hot.img" vdb --subdriver raw --live
act virsh setmem "$d" 384M --live
act virsh setvcpus "$d" 1 --live
note "VNC client connect and disconnect (graphics event)"
perl "$(dirname "$0")/rfb.pl" /run/neo-vnc/$d.sock
sleep 2
act virsh qemu-monitor-command "$d" --hmp "system_reset"
act virsh reset "$d"
act virsh shutdown "$d"
sleep 8
virsh domstate "$d"
act virsh destroy "$d"
act virsh start "$d"
sleep 3
act virsh managedsave "$d"
act virsh start "$d"
act virsh destroy "$d"
act virsh snapshot-delete "$d" e1 --metadata
act virsh undefine "$d" --nvram --snapshots-metadata
sleep 1
kill "$evpid" 2>/dev/null
wait "$evpid" 2>/dev/null
note "raw stream"
cat "$ev"
stepsh "wc -l < $ev; awk '{print \$4}' $ev | sort | uniq -c"

item "07 filtered stream: --event lifecycle --domain, and --event lifecycle without --loop"
nuke "$d"
domxml "$d" qcow2
virsh define "$work/$d.xml" >/dev/null
(virsh event --domain "$d" --event lifecycle --loop --timeout 12 >"$ev.f" 2>&1 &)
sleep 1
virsh start "$d" >/dev/null
sleep 2
virsh destroy "$d" >/dev/null
sleep 12
cat "$ev.f"

item "07 libvirtd restart while an event stream is open (qemu keeps running?)"
virsh start "$d" >/dev/null
sleep 3
(virsh event --all --loop --timestamp >"$ev.r" 2>&1 &)
sleep 2
step systemctl restart libvirtd
sleep 5
step virsh list --all
step virsh domstate "$d"
sleep 1
note "event stream output across the restart"
cat "$ev.r"
stepsh 'ps -eo pid,args | grep "[v]irsh event" | cut -c1-80'
pkill -f "virsh event" || true
note "does an event stream notice a new connection after the restart? start a fresh one and stop the domain"
(virsh event --all --loop --timestamp --timeout 6 >"$ev.r2" 2>&1 &)
sleep 1
virsh destroy "$d" >/dev/null
sleep 7
cat "$ev.r2"
nuke "$d"
rm -rf /run/neo-vnc
