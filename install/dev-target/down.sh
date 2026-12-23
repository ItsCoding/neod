#!/usr/bin/env bash
# Removes the real-host dev target container (NEO_DEV_TARGET_NAME, default neo-dev-target) and its anonymous
# volumes (rm -v: left behind, they were what filled the Docker VM disk);
# with --image also removes the image neo-dev-target, which all instances share.
# Returns 0 only when the container is gone (see neo_dt_remove_container in env.sh).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
. "$here/env.sh"
container="$NEO_DEV_TARGET_NAME"

neo_dt_remove_container "$container"
if [ "${1:-}" = "--image" ]; then
	docker image rm neo-dev-target >/dev/null 2>&1 || true
fi
echo "$container removed."
