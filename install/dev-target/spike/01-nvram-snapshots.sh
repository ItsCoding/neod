#!/usr/bin/env bash
# Item 1: UEFI domains with raw vs qcow2 NVRAM, internal vs external snapshots, running and stopped.
. "$(dirname "$0")/lib.sh"

item "01 NVRAM snapshots: define"
nuke s1raw s1qcow
rm -f "$work"/s1*.qcow2
domxml s1raw raw
domxml s1qcow qcow2
step virsh define "$work/s1raw.xml"
step virsh define "$work/s1qcow.xml"
step virsh dumpxml s1qcow --xpath '//os'
step virsh start s1qcow
stepsh 'sleep 3; virsh domstate s1qcow; ls -l /var/lib/libvirt/qemu/nvram/; qemu-img info /var/lib/libvirt/qemu/nvram/s1qcow_VARS.qcow2'
stepsh 'ps -eo args | grep [q]emu-system | tr " " "\n" | grep -E "pflash|nvram|VARS|blockdev" | head -8'
step virsh destroy s1qcow
nuke s1raw s1qcow

# try DOMAIN STATE FLAVOUR-ARGS...: fresh domain in the given state, one snapshot attempt, then clean up.
try() {
	local d=$1 state=$2
	shift 2
	nuke "$d"
	rm -f "$work/$d".*.qcow2 "$work/$d".mem* "$work/$d.qcow2" "$work/$d.snapA"
	domxml "$d" "$([ "$d" = s1raw ] && echo raw || echo qcow2)"
	virsh define "$work/$d.xml" >/dev/null
	if [ "$state" = running ]; then
		virsh start "$d" >/dev/null
		sleep 4
	fi
	note "$d ($state): snapshot-create-as $*"
	step virsh snapshot-create-as "$d" snapA "$@"
	step virsh snapshot-list "$d"
	stepsh "virsh domblklist $d --details; qemu-img info -U --backing-chain \$(virsh domblklist $d | awk '/vda/{print \$NF}') | grep -E 'image:|backing file:|format:'"
}

for d in s1raw s1qcow; do
	for state in stopped running; do
		item "01 $d $state"
		try "$d" "$state"
		try "$d" "$state" --disk-only
		try "$d" "$state" --disk-only --atomic --diskspec "vda,snapshot=external,file=$work/$d.ext.qcow2" --diskspec "sda,snapshot=no"
		try "$d" "$state" --diskspec "vda,snapshot=internal" --diskspec "sda,snapshot=no"
		try "$d" "$state" --memspec "file=$work/$d.mem,snapshot=external" --diskspec "vda,snapshot=external,file=$work/$d.extm.qcow2" --diskspec "sda,snapshot=no"
	done
done
nuke s1raw s1qcow

item "01 qcow2 NVRAM: does an internal snapshot record the NVRAM, and does revert work"
d=s1qcow
nuke "$d"
rm -f "$work/$d".*.qcow2 "$work/$d.qcow2" "$work/$d.snapA"
domxml "$d" qcow2
virsh define "$work/$d.xml" >/dev/null
virsh start "$d" >/dev/null
sleep 4
step virsh snapshot-create-as "$d" snapA
step virsh snapshot-revert "$d" snapA
step virsh domstate "$d"
step virsh destroy "$d"
step qemu-img snapshot -l /var/lib/libvirt/qemu/nvram/${d}_VARS.qcow2
step qemu-img snapshot -l "$work/$d.qcow2"
step virsh snapshot-revert "$d" snapA --paused
step virsh domstate "$d"
step virsh destroy "$d"
note "stopped domain, internal snapshot"
step virsh snapshot-create-as "$d" snapB
step qemu-img snapshot -l /var/lib/libvirt/qemu/nvram/${d}_VARS.qcow2
step virsh snapshot-revert "$d" snapB
step virsh domstate "$d"
note "refused: undefine with snapshots, with and without --nvram"
step virsh undefine "$d"
step virsh undefine "$d" --nvram
step virsh undefine "$d" --nvram --snapshots-metadata
nuke "$d"

# nvramvariant NAME TEMPLATE-FORMAT PRECREATE: qcow2 NVRAM with the raw stock VARS template declared, file pre-created or not.
nvramvariant() {
	local name=$1 tfmt=$2 pre=$3 f=/var/lib/libvirt/qemu/nvram/${1}_VARS.qcow2
	nuke "$name"
	rm -f "$work/$name".* "$f"
	domxml "$name" qcow2
	sed -i "s|templateFormat='qcow2'|templateFormat='$tfmt'|; s|template='$vars_qcow2'|template='$vars'|" "$work/$name.xml"
	[ "$pre" = yes ] && qemu-img convert -f raw -O qcow2 "$vars" "$f"
	stepsh "grep nvram $work/$name.xml"
	step virsh define "$work/$name.xml"
	step virsh start "$name"
	sleep 4
	step virsh domstate "$name"
	step virsh snapshot-create-as "$name" snapA
	stepsh "ls -l $f; virsh dumpxml $name --xpath '//nvram'"
	nuke "$name"
	stepsh "ls $f 2>&1"
}

item "01 qcow2 NVRAM with the raw template declared (the layout the design doc describes)"
note "no pre-created file, templateFormat=raw"
nvramvariant s1v1 raw no
note "pre-created qcow2 file at the nvram path, templateFormat=raw"
nvramvariant s1v2 raw yes
