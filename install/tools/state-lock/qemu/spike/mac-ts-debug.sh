#!/usr/bin/env bash
# Spike S2 (Mac side): a patient TCP try from the test client to ip:port, and the client's view of the peer.
set -u
ip="${1:?ip}"
port="${2:-443}"
C=neo-hs-client
docker exec "$C" wget -O - -q --no-check-certificate -T 40 "https://$ip:$port/status" 2>&1 | tail -3
echo "rc=$?"
docker exec "$C" tailscale status 2>&1
docker exec "$C" tailscale debug peer-relay-sessions 2>&1 | head -3
docker logs "$C" --since 3m 2>&1 | tail -15 | cut -c1-200
