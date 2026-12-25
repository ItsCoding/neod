#!/usr/bin/env bash
# Spike (Mac side): a pre-auth key tagged tag:neod-unlock from the throw-away headscale, then spike/12-ts-unlock-node.sh in the guest VM.
#   mac-ts-unlock.sh VM
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
Q="$HERE/.."
key="$(bash "$Q/headscale.sh" authkey --tag tag:neod-unlock)"
bash "$Q/vmssh.sh" "${1:?vm}" --script "$HERE/12-ts-unlock-node.sh" "$key"
