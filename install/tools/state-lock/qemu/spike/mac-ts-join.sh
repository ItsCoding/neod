#!/usr/bin/env bash
# Spike (Mac side): gets a pre-auth key from the throw-away headscale and runs spike/05-ts-join.sh in the guest.
#   mac-ts-join.sh VM HOSTNAME [TAG]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
Q="$HERE/.."
vm="${1:?vm}"
name="${2:?hostname}"
tag="${3:-}"
if [ -n "$tag" ]; then
	key="$(bash "$Q/headscale.sh" authkey --tag "$tag")"
else
	key="$(bash "$Q/headscale.sh" authkey)"
fi
bash "$Q/vmssh.sh" "$vm" --script "$HERE/05-ts-join.sh" "$key" "$name"
