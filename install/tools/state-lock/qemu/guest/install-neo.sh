#!/bin/bash
# Installs neo from the extracted release in /home/user/neo like the NUC (run in the guest as root; detaches, log in /var/tmp/install-neo.log).
#   install-neo.sh [extra install.sh flags]
# QEMU has no KVM here (--allow-tcg), no tailscale/cloudflared/bridge/gateway/netflows: those are NUC-only checks (MUST-PROVE S12).
set -u
cd /home/user/neo || exit 1
nohup bash install/install.sh --allow-tcg --no-tailscale --no-cloudflared --no-virtio-win --skip-bridge --skip-gateway --no-netflows --login-user neo-host --yes "$@" >/var/tmp/install-neo.log 2>&1 </dev/null &
echo "started pid $!"
