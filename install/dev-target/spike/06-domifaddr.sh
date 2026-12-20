#!/usr/bin/env bash
# Item 6: domifaddr with the default NAT network (lease source), a host-only bridge (arp source) and the guest agent.
. "$(dirname "$0")/lib.sh"

d=s6net

item "06 setup: default NAT network and a host-only bridge br0 (192.168.99.1/24, no physical NIC)"
step virsh net-info default
stepsh 'ip link del br0 2>/dev/null; ip link add br0 type bridge && ip addr add 192.168.99.1/24 dev br0 && ip link set br0 up && ip -4 addr show br0'

nuke "$d"
rm -f "$work/$d".*
domxml "$d" qcow2 "<interface type='network'><source network='default'/><model type='virtio'/></interface>
	<interface type='bridge'><source bridge='br0'/><model type='virtio'/></interface>
	<channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'/></channel>"
step virsh define "$work/$d.xml"

item "06 domifaddr on a stopped domain"
step virsh domifaddr "$d"
step virsh domiflist "$d"

item "06 running guest, no DHCP client run yet, no agent"
step virsh start "$d"
sleep 3
step virsh domiflist "$d"
step virsh domifaddr "$d"
step virsh domifaddr "$d" --source agent
step virsh domifaddr "$d" --source arp

item "06 guest: bring the NICs up, DHCP on NAT, static address on the bridge"
gsh "$d" 'ip link' 'ip link set eth0 up' 'udhcpc -i eth0 -q -n' 'ip -4 addr show eth0' 'ip link set eth1 up' 'ip addr add 192.168.99.2/24 dev eth1' 'ping -c 2 -W 3 192.168.99.1' 'ping -c 2 -W 5 192.168.122.1'

item "06 domifaddr after DHCP, before the agent exists"
step virsh domifaddr "$d"
step virsh domifaddr "$d" --source lease
step virsh domifaddr "$d" --source arp
step virsh domifaddr "$d" --source agent
step virsh net-dhcp-leases default
stepsh 'ip neigh show dev br0; ip neigh show dev virbr0'

item "06 guest: install qemu-guest-agent from the Alpine mirror via the NAT network and start it"
gsh "$d" 'echo https://dl-cdn.alpinelinux.org/alpine/latest-stable/main > /etc/apk/repositories; echo https://dl-cdn.alpinelinux.org/alpine/latest-stable/community >> /etc/apk/repositories' 'wget -q -O /dev/null https://dl-cdn.alpinelinux.org/ && echo INTERNET-OK' 'apk add qemu-guest-agent 2>&1 | tail -3' 'for p in /sys/class/virtio-ports/*; do grep -q guest_agent $p/name && echo GA_PATH=/dev/$(basename $p) > /etc/conf.d/qemu-guest-agent; done; cat /etc/conf.d/qemu-guest-agent' 'rc-service qemu-guest-agent start' 'rc-service qemu-guest-agent status'

item "06 domifaddr with the agent running"
step virsh domifaddr "$d" --source agent
step virsh domifaddr "$d" --source agent --full
step virsh domifaddr "$d" --source lease
step virsh domifaddr "$d" --source arp
step virsh domifaddr "$d"
step virsh qemu-agent-command "$d" '{"execute":"guest-ping"}'
stepsh "virsh qemu-agent-command $d '{\"execute\":\"guest-network-get-interfaces\"}' | cut -c1-900"
step virsh guestinfo "$d" --os --hostname
step virsh guestinfo "$d" --interface
step virsh domstate "$d" --reason

item "06 paused domain and agent source after destroy"
step virsh suspend "$d"
step virsh domifaddr "$d" --source agent
step virsh domifaddr "$d" --source lease
step virsh resume "$d"
step virsh destroy "$d"
step virsh domifaddr "$d"

nuke "$d"
stepsh 'ip link del br0'
