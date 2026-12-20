#!/usr/bin/env bash
# A4 spike (Assistant VM input): RFB client on the VNC unix socket while a second viewer is connected, German keys, speed, pointer
# events with a USB tablet, whether qemu-monitor-command taints the domain, and the guest agent (guest-exec, guest-file-*).
# Findings go to docs/superpowers/specs/assistant-vm-input-spike-findings.md.
# NOT YET RUN: written while the dev target could not start (Docker Desktop was stopped). Run: bash install/dev-target/spike/run.sh 00 09
. "$(dirname "$0")/lib.sh"

send="$(dirname "$0")/rfb-send.pl"
d=s9in
log=/var/log/libvirt/qemu/$d.log

nuke "$d"
rm -f "$work/$d".*
item "09 setup: Alpine live guest, VNC socket with keymap de, USB tablet, guest agent channel, NAT"
domxml "$d" qcow2 "<controller type='usb' model='qemu-xhci'/>
		<input type='tablet' bus='usb'/>
		<interface type='network'><source network='default'/><model type='virtio'/></interface>
		<channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'/></channel>" "<graphics type='vnc' keymap='de'><listen type='socket'/></graphics>"
step virsh define "$work/$d.xml"
step virsh start "$d"
step virsh domdisplay "$d"
sock="$(virsh domdisplay "$d" | sed -n 's|^vnc+unix://||p')"
echo "socket=$sock"

item "09 guest: network, guest agent, German console keymap (serial console)"
gsh "$d" 'ip link set eth0 up' 'udhcpc -i eth0 -q -n' \
	'echo https://dl-cdn.alpinelinux.org/alpine/latest-stable/main > /etc/apk/repositories; echo https://dl-cdn.alpinelinux.org/alpine/latest-stable/community >> /etc/apk/repositories' \
	'apk add qemu-guest-agent kbd-bkeymaps 2>&1 | tail -3' \
	'for p in /sys/class/virtio-ports/*; do grep -q guest_agent $p/name && echo GA_PATH=/dev/$(basename $p) > /etc/conf.d/qemu-guest-agent; done; rc-service qemu-guest-agent start' \
	'zcat /usr/share/bkeymaps/de/de.bmap.gz | loadkmap; echo keymap-loaded=$?' \
	'cat /proc/bus/input/devices | grep -E "^(N:|H:)"'
step virsh guestinfo "$d" --os

item "09 a: an RFB client sends keys while a second viewer holds a connection (QEMU share policy)"
note "the second connection stands in for the owner's noVNC (shared session)"
perl "$send" "$sock" hold:25 >"$work/$d.owner.log" 2>&1 &
owner=$!
sleep 2
stepsh "ss -xp | grep -c \"$sock\""
step perl "$send" "$sock" "t:de:root"$'\n' w:3000 "t:de:cat > /tmp/de-typed"$'\n' w:500
note "plain ASCII and the German characters, then Ctrl-D"
step perl "$send" "$sock" "t:de:Hello World 0123456789 @ [x]{y} \\ | ~ < > ä ö ü ß Ä Ö Ü ! \" § \$ % & / ( ) = ? + * # ' - _ . , : ; ^ "$'\n' k:ffe3:1 k:64:1 k:64:0 k:ffe3:0
wait "$owner"
cat "$work/$d.owner.log"
gsh "$d" 'od -An -c /tmp/de-typed' 'wc -c /tmp/de-typed'

item "09 b: pointer events with the USB tablet (absolute): read the guest's input devices over the serial console"
stepsh "virsh dumpxml $d --xpath '//input'"
gsh "$d" 'for dev in /dev/input/event*; do (timeout 15 cat $dev > /tmp/$(basename $dev).cap 2>/dev/null &); done; echo capturing'
step perl "$send" "$sock" p:100:100:0 p:100:100:1 p:100:100:0 p:700:500:0 p:1279:799:0
sleep 16
gsh "$d" 'ls -l /tmp/*.cap' 'for f in /tmp/event*.cap; do echo $f; od -An -tx1 -N96 $f; done'
note "decode: each 24-byte input_event is time(16) type(2) code(2) value(4); type 03 = EV_ABS, code 0000 = ABS_X, 0001 = ABS_Y; type 01 code 0110 = BTN_LEFT"

item "09 c: typing speed: 400 characters with 5 ms, 1 ms and no pause between keys; how many arrive"
for delay in 5 1 0; do
	gsh "$d" 'rm -f /tmp/speed' 'echo ready'
	step perl "$send" "$sock" "t:de:cat > /tmp/speed"$'\n' w:300
	step env RFB_DELAY_MS=$delay perl "$send" "$sock" "t:de:$(head -c 400 /dev/zero | tr '\0' 'a')"$'\n' k:ffe3:1 k:64:1 k:64:0 k:ffe3:0 w:1500
	gsh "$d" "echo delay=$delay; wc -c /tmp/speed"
done

item "09 d: does virsh qemu-monitor-command taint the domain (only relevant if RFB fails)"
stepsh "grep -c -i taint $log"
step virsh qemu-monitor-command "$d" --hmp 'info mice'
stepsh "grep -i taint $log"
step virsh send-key "$d" KEY_A
stepsh "grep -c -i taint $log"

item "09 e: guest agent: guest-exec, guest-exec-status, guest-file-* through virsh qemu-agent-command"
step virsh qemu-agent-command "$d" '{"execute":"guest-ping"}'
step virsh qemu-agent-command "$d" '{"execute":"guest-exec","arguments":{"path":"/bin/echo","arg":["hello","agent"],"capture-output":true}}'
sleep 1
note "pid from the line above: replace PID if the transcript shows another one (the probe reads it)"
pid="$(virsh qemu-agent-command "$d" '{"execute":"guest-exec","arguments":{"path":"/bin/sh","arg":["-c","echo out; echo err >&2; exit 3"],"capture-output":true}}' | sed -n 's/.*"pid":\([0-9]*\).*/\1/p')"
sleep 1
step virsh qemu-agent-command "$d" "{\"execute\":\"guest-exec-status\",\"arguments\":{\"pid\":$pid}}"
note "out-data / err-data are base64: b3V0Cg== is 'out'"
pid="$(virsh qemu-agent-command "$d" '{"execute":"guest-exec","arguments":{"path":"/bin/sleep","arg":["30"],"capture-output":true}}' | sed -n 's/.*"pid":\([0-9]*\).*/\1/p')"
step virsh qemu-agent-command "$d" "{\"execute\":\"guest-exec-status\",\"arguments\":{\"pid\":$pid}}"
note "a running command: exited false, no out-data until it exits"
step virsh qemu-agent-command "$d" '{"execute":"guest-file-open","arguments":{"path":"/tmp/agent-file","mode":"w"}}'
step virsh qemu-agent-command "$d" '{"execute":"guest-file-write","arguments":{"handle":1000,"buf-b64":"aGVsbG8gZmlsZQo="}}'
step virsh qemu-agent-command "$d" '{"execute":"guest-file-close","arguments":{"handle":1000}}'
step virsh qemu-agent-command "$d" '{"execute":"guest-file-open","arguments":{"path":"/tmp/agent-file","mode":"r"}}'
step virsh qemu-agent-command "$d" '{"execute":"guest-file-read","arguments":{"handle":1001,"count":4096}}'
step virsh qemu-agent-command "$d" '{"execute":"guest-file-close","arguments":{"handle":1001}}'
note "handles 1000 and 1001 are what a fresh agent hands out first; the transcript shows the real ones"
step virsh qemu-agent-command "$d" '{"execute":"guest-file-open","arguments":{"path":"/tmp/does-not-exist","mode":"r"}}'
step virsh qemu-agent-command "$d" '{"execute":"guest-exec","arguments":{"path":"/no/such/binary","capture-output":true}}'
step virsh qemu-agent-command "$d" --timeout 5 '{"execute":"guest-ping"}'
stepsh "grep -c -i taint $log"

nuke "$d"
