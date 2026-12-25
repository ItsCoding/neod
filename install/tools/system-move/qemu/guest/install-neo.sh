#!/bin/bash
# Installs neo from the extracted release in /home/user/neo like the NUC (run in the guest as root; detaches, log in /var/tmp/install-neo.log).
# Unlike the state-lock harness this one KEEPS the tailscale package (stage 62, the owner's own `tailscale up` is the only thing it never does):
# the unlock environment's separate Tailscale node (E4) is made from the host's tailscale binaries.
# QEMU has no KVM here (--allow-tcg); cloudflared, the bridge, the gateway and netflows are NUC-only checks.
#   install-neo.sh [extra install.sh flags]
set -u
cd /home/user/neo || exit 1
nohup bash install/install.sh --allow-tcg --no-cloudflared --no-virtio-win --skip-bridge --skip-gateway --no-netflows --login-user user --yes "$@" >/var/tmp/install-neo.log 2>&1 </dev/null &
echo "started pid $!"
