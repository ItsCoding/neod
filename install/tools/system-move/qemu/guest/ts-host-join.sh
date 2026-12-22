#!/bin/bash
# E4, before the move: the host joins the throw-away headscale as its own node (what the NUC's tailscaled is). The key is in /home/user/m5-ts-host.key (a file, 0600);
# tailscale reads it with auth-key=file:. The control server is https://neo-headscale:18080 = the runner's loopback seen through QEMU's 10.0.2.2; its CA is trusted system-wide.
set -euo pipefail
grep -q neo-headscale /etc/hosts || echo '10.0.2.2 neo-headscale' >>/etc/hosts
install -m 0644 /home/user/neo-test-ca.pem /usr/local/share/ca-certificates/neo-test-ca.crt
update-ca-certificates >/dev/null 2>&1
grep -q '^TS_NO_LOGS_NO_SUPPORT=true' /etc/default/tailscaled 2>/dev/null || echo 'TS_NO_LOGS_NO_SUPPORT=true' >>/etc/default/tailscaled
systemctl enable --now tailscaled >/dev/null 2>&1
sleep 3
chmod 0600 /home/user/m5-ts-host.key
tailscale up --login-server=https://neo-headscale:18080 --auth-key=file:/home/user/m5-ts-host.key --hostname=neo-host --accept-dns=false --accept-routes=false
rm -f /home/user/m5-ts-host.key
ip="$(tailscale ip -4 | head -n 1)"
printf '%s\n' "$ip" >/var/tmp/m5-host-ts-ip
pass E4 "the host joined the test tailnet as its own node: $ip"
