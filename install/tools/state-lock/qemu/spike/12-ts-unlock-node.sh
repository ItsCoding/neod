#!/bin/bash
# Spike S2 (owner answer 2026-12-21): the SEPARATE locked-mode Tailscale node. A second tailscaled (userspace, own socket) joins headscale with a key
# tagged tag:neod-unlock under the name neo-host-unlock; its state file is what the hook copies into the unlock environment. The host node (neo-host)
# is untouched. Args: AUTHKEY (a key made with `headscale.sh authkey --tag tag:neod-unlock`)
set -euo pipefail
key="${1:?authkey}"
d=/etc/neo/preboot/ts-unlock
install -d -m 0700 "$d"
rm -f "$d/tailscaled.state"
pkill -f 'tailscaled --state=/etc/neo/preboot/ts-unlock' || true
nohup env TS_NO_LOGS_NO_SUPPORT=true /usr/sbin/tailscaled --state="$d/tailscaled.state" --socket=/run/ts-unlock.sock --tun=userspace-networking --port=0 >/var/tmp/ts-unlock.log 2>&1 &
sleep 4
tailscale --socket=/run/ts-unlock.sock up --login-server=https://neo-headscale:18080 --authkey="$key" --hostname=neo-host-unlock --accept-dns=false --accept-routes=false
sleep 3
tailscale --socket=/run/ts-unlock.sock status
tailscale --socket=/run/ts-unlock.sock ip -4
ls -la "$d"
pkill -f 'tailscaled --state=/etc/neo/preboot/ts-unlock' || true
sleep 2
info S2 "unlock node state: $(stat -c %s "$d/tailscaled.state") bytes, mode $(stat -c %a "$d/tailscaled.state")"
