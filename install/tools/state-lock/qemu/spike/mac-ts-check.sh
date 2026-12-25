#!/usr/bin/env bash
# Spike S2 (Mac side): from the headscale test client (tag:neod-test, kernel tun) to a node of the tailnet: ping path, the lock page on 443, dropbear on 2222,
# and two ports the ACL does not open: a refused port answers at once (RST), a port dropped by the ACL runs into the timeout. Timings are in seconds.
#   mac-ts-check.sh TAILSCALE_IP [OPEN_PORT_NOT_IN_ACL]
set -u
ip="${1:?ip}"
other="${2:-22}"
C=neo-hs-client
echo "--- tailscale ping"
docker exec "$C" tailscale ping --c 3 --timeout 10s "$ip" 2>&1 | tail -3
echo "--- https :443 /status (the lock page over the tailnet)"
docker exec "$C" wget -q --no-check-certificate -O - -T 15 "https://$ip:443/status" 2>&1 | head -c 200
echo
echo "--- tcp :2222 banner (dropbear)"
docker exec "$C" sh -c "echo | nc -w 5 $ip 2222 | head -c 25" 2>&1 | head -1
for p in "$other" 8080; do
	t0=$(date +%s)
	docker exec "$C" sh -c "nc -z -w 6 $ip $p; echo nc-rc=\$?" 2>&1 | tail -1
	echo "--- tcp :$p took $(($(date +%s) - t0)) s (ACL drop = ~6 s timeout; closed-but-allowed = instant refuse)"
done
