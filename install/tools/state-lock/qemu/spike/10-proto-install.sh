#!/bin/bash
# Spike: installs the prototype hook/scripts from /home/user/proto into initramfs-tools and writes /etc/neo/preboot{.conf,/*} for the knobs given as
# VAR=VALUE arguments (WITH_NODE WITH_CA WITH_CRYPTSETUP WITH_DNSMASQ TS_STATE MODULES IFACE PARTUUID IPLINE TS_FLAGS). Does NOT build an image.
set -euo pipefail
P=/home/user/proto
for a in "$@"; do export "${a?}"; done
install -m 0755 "$P/hook-neo-preboot" /etc/initramfs-tools/hooks/neo-preboot
install -m 0755 "$P/init-premount-neo-preboot" /etc/initramfs-tools/scripts/init-premount/neo-preboot
install -m 0755 "$P/local-top-neo-preboot" /etc/initramfs-tools/scripts/local-top/neo-preboot
install -m 0755 "$P/init-bottom-neo-preboot" /etc/initramfs-tools/scripts/init-bottom/neo-preboot
install -d -m 0755 /opt/neo/current/app/dist/preboot
install -m 0644 "$P/unlock-spike.js" /opt/neo/current/app/dist/preboot/unlock-spike.js
install -d -m 0700 /etc/neo/preboot
echo '{ "version": 1 }' >/etc/neo/preboot.conf
cat >/etc/neo/preboot/spike.env <<EOF
WITH_NODE=${WITH_NODE:-1}
WITH_CA=${WITH_CA:-1}
WITH_CRYPTSETUP=${WITH_CRYPTSETUP:-1}
WITH_DNSMASQ=${WITH_DNSMASQ:-1}
TS_STATE=${TS_STATE:-}
EOF
cat >/etc/neo/preboot/conf.env <<EOF
PARTUUID=${PARTUUID:-00000000-0000-0000-0000-000000000000}
IFACE=${IFACE:-enp0s2}
TS_FLAGS="${TS_FLAGS:-}"
EOF
echo '10.0.2.2 neo-headscale' >/etc/neo/preboot/hosts
printf 'listen-address=127.0.0.1\nbind-interfaces\nno-resolv\naddress=/neo.example.com/10.0.2.15\n' >/etc/neo/preboot/dnsmasq.conf
sed -i '/^MODULES=/d;/^IP=/d' /etc/initramfs-tools/initramfs.conf
echo "MODULES=${MODULES:-most}" >>/etc/initramfs-tools/initramfs.conf
[ -z "${IPLINE:-}" ] || echo "IP=$IPLINE" >>/etc/initramfs-tools/initramfs.conf
grep -E '^(MODULES|IP|COMPRESS)=' /etc/initramfs-tools/initramfs.conf
