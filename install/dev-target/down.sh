#!/usr/bin/env bash
# Removes the real-host dev target container (NEO_DEV_TARGET_NAME, default neo-dev-target) and its anonymous
# volumes (rm -v: left behind, they were what filled the Docker VM disk);
# with --image also removes the image neo-dev-target, which all instances share.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
. "$here/env.sh"
container="$NEO_DEV_TARGET_NAME"

docker rm -f -v "$container" >/dev/null 2>&1 || true
if [ "${1:-}" = "--image" ]; then
	docker image rm neo-dev-target >/dev/null 2>&1 || true
fi
echo "$container removed."
