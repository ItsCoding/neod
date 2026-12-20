#!/usr/bin/env bash
# Item 4: VNC over a unix socket, with and without an explicit path, with and without a password; a real RFB client connects.
. "$(dirname "$0")/lib.sh"

rfb="$(dirname "$0")/rfb.pl"
d=s4vnc

# try LABEL GRAPHICS-XML: define, start, inspect, connect as root / as an unprivileged user / as that user in group libvirt-qemu, stop, start again.
try() {
	local label=$1 gfx=$2
	item "04 $label"
	nuke "$d"
	rm -f "$work/$d".*
	domxml "$d" qcow2 "" "$gfx"
	step virsh define "$work/$d.xml"
	step virsh start "$d"
	sleep 5
	step virsh dumpxml "$d" --xpath '//graphics'
	step virsh domdisplay "$d"
	step virsh vncdisplay "$d"
	sock="$(virsh dumpxml "$d" --xpath '//graphics/@socket' 2>/dev/null | sed -n 's/.*socket="\(.*\)"/\1/p')"
	echo "socket=$sock"
	stepsh "namei -m $sock"
	note "client as root"
	step perl "$rfb" "$sock"
	note "client as user (uid 1000, not in libvirt-qemu)"
	step runuser -u user -- perl "$rfb" "$sock"
	note "client as user with group libvirt-qemu"
	step runuser -u user -g libvirt-qemu -- perl "$rfb" "$sock"
	stepsh "ss -xlp | grep -F $sock | cut -c1-140"
	step virsh destroy "$d"
	stepsh "ls -l $sock 2>&1"
	note "start again (stale socket file, if any, must not block qemu)"
	step virsh start "$d"
	sleep 4
	step perl "$rfb" "$sock"
	step virsh destroy "$d"
	nuke "$d"
}

note "root-owned directory: qemu cannot create the socket there (reset first: install -d does not chown a directory that exists, e.g. left by an earlier run)"
rm -rf /run/neo-vnc
install -d -m 0755 /run/neo-vnc
try "A1: explicit socket path in a root-owned 0755 dir" "<graphics type='vnc' socket='/run/neo-vnc/$d.sock'/>"

rm -rf /run/neo-vnc
install -d -o libvirt-qemu -g libvirt-qemu -m 0755 /run/neo-vnc
try "A2: explicit socket path in a libvirt-qemu-owned 0755 dir" "<graphics type='vnc' socket='/run/neo-vnc/$d.sock'/>"
try "B: listen type=socket without a path (libvirt picks it)" "<graphics type='vnc'><listen type='socket'/></graphics>"
try "C: explicit path in the libvirt runtime dir" "<graphics type='vnc' socket='/run/libvirt/qemu/$d.vnc'/>"
try "D: explicit path plus VNC password" "<graphics type='vnc' socket='/run/neo-vnc/$d.sock' passwd='secret'/>"

item "04 E: socket combined with autoport or websocket"
for g in "<graphics type='vnc' socket='/run/neo-vnc/$d.sock' autoport='yes'/>" "<graphics type='vnc' socket='/run/neo-vnc/$d.sock' websocket='-1'/>"; do
	nuke "$d"
	domxml "$d" qcow2 "" "$g"
	step virsh define "$work/$d.xml"
	step virsh dumpxml "$d" --xpath '//graphics'
done
nuke "$d"

item "04 F: screenshot through libvirt (display works without a viewer)"
domxml "$d" qcow2 "" "<graphics type='vnc' socket='/run/neo-vnc/$d.sock'/>"
virsh define "$work/$d.xml" >/dev/null
virsh start "$d" >/dev/null
sleep 8
step virsh screenshot "$d" "$work/$d.png"
stepsh "head -c 8 $work/$d.png | od -c | head -1; ls -l $work/$d.png"
nuke "$d"
rm -rf /run/neo-vnc
