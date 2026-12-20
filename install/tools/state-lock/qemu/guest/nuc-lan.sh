#!/bin/bash
# The NUC's second NIC (the "NAS segment", 192.168.77.2/24) by its MAC.
set -euo pipefail
cat >/etc/systemd/network/20-nas-lan.network <<'EOT'
[Match]
MACAddress=52:54:00:77:00:02
[Network]
Address=192.168.77.2/24
EOT
systemctl restart systemd-networkd
sleep 3
ip -o -4 addr show | grep 192.168.77 || true
ping -c 2 -W 3 192.168.77.1 | tail -2
