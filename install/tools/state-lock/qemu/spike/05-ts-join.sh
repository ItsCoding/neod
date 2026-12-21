#!/bin/bash
# Spike S2 prep: the guest joins the throw-away headscale as the "host node" (state in /var/lib/tailscale), like the NUC's own tailscaled.
# Args: AUTHKEY [HOSTNAME]. Needs /home/user/neo-test-ca.pem (the test CA, put there by the Mac side).
# The server is https://neo-headscale:18080 = the Mac's loopback seen through QEMU user-mode networking (10.0.2.2); its CA is trusted system-wide.
set -euo pipefail
key="${1:?authkey}"
name="${2:-neo-host}"
grep -q neo-headscale /etc/hosts || echo '10.0.2.2 neo-headscale' >>/etc/hosts
install -m 0644 /home/user/neo-test-ca.pem /usr/local/share/ca-certificates/neo-test-ca.crt
update-ca-certificates 2>&1 | tail -1
# no uploads to Tailscale's log service from a test node (tailscaled.service reads /etc/default/tailscaled)
grep -q "^TS_NO_LOGS_NO_SUPPORT=true" /etc/default/tailscaled 2>/dev/null || echo "TS_NO_LOGS_NO_SUPPORT=true" >>/etc/default/tailscaled
systemctl stop tailscaled || true
rm -f /var/lib/tailscale/tailscaled.state
systemctl enable --now tailscaled
sleep 3
tailscale up --login-server=https://neo-headscale:18080 --authkey="$key" --hostname="$name" --accept-dns=false --accept-routes=false
sleep 5
tailscale status
tailscale ip -4
ls -la /var/lib/tailscale/
