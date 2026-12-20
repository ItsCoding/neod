#!/bin/bash
# Sets neo's owner up (setup link token -> password) and signs the API client in. Run in the guest as root after install.
set -euo pipefail
OWNER_PW='an owner password for the dry runs'
mkdir -p /root/harness
cp /home/user/harness/neoapi.mjs /root/harness/neoapi.mjs
out="$(neo setup-token 2>&1 || true)"
token="$(printf "%s" "$out" | grep -Eo "[A-Za-z0-9_-]{32,}" | tail -n 1)"
if [ -n "$token" ]; then
	/opt/neo/node/bin/node /root/harness/neoapi.mjs setup "$token" "$OWNER_PW"
else
	echo "no setup token (owner exists?): $out" | head -3
	/opt/neo/node/bin/node /root/harness/neoapi.mjs login "$OWNER_PW"
fi
/opt/neo/node/bin/node /root/harness/neoapi.mjs query backups.docker.get
