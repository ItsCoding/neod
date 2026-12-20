#!/bin/bash
# The "NAS" VM: a Debian cloud image with an NFS server (v3 and v4) on the second NIC (192.168.77.1), exporting /export. The NUC VM has 192.168.77.2.
#   provision-nas.sh [squash]     "squash" exports with root_squash (a NAS that maps root to nobody), default no_root_squash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
hostnamectl set-hostname nas
apt-get update -qq
apt-get install -y -qq nfs-kernel-server
mkdir -p /export
chmod 0777 /export
# the second NIC is the one without the default route
lan="$(ip -o link show | awk -F': ' '$2 != "lo" { print $2 }' | grep -v '^enp0s2$' | head -n 1)"
cat >/etc/systemd/network/20-nas-lan.network <<EOF
[Match]
Name=$lan
[Network]
Address=192.168.77.1/24
EOF
systemctl enable systemd-networkd >/dev/null 2>&1 || true
systemctl restart systemd-networkd
opts="rw,sync,no_subtree_check,insecure,no_root_squash"
[ "${1:-}" != squash ] || opts="rw,sync,no_subtree_check,insecure,root_squash,anonuid=65534,anongid=65534"
echo "/export 192.168.77.0/24($opts)" >/etc/exports
exportfs -ra
systemctl enable --now nfs-server
exportfs -v
echo "lan nic: $lan"
