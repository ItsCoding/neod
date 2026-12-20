#!/usr/bin/env bash
# Runs the libvirt spike probes inside the dev target (NEO_DEV_TARGET_NAME, default neo-dev-target) and keeps the transcript.
# Usage: run.sh [probe-number...]   e.g. run.sh 00 01   (default: all). Transcripts: install/dev-target/.state/spike/NN.log
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
container="${NEO_DEV_TARGET_NAME:-neo-dev-target}"
out="${NEO_SPIKE_OUT:-$here/../.state/spike}"

# NEO_SPIKE_ARCH (aarch64|x86_64) and NEO_SPIKE_WORK are passed on to the probes, see lib.sh. Default: the container's architecture.
mkdir -p "$out"
docker exec "$container" rm -rf /opt/neo-spike
docker cp "$here" "$container:/opt/neo-spike"

if [ "$#" -eq 0 ]; then
	set -- 00 01 02 03 04 05 06 07 08
fi
for n in "$@"; do
	probe="$(cd "$here" && ls "$n"-*.sh)"
	echo "== $probe"
	docker exec --env NEO_SPIKE_ARCH --env NEO_SPIKE_WORK "$container" bash "/opt/neo-spike/$probe" >"$out/$n.log" 2>&1 || echo "$probe exited non-zero"
done
echo "transcripts in $out"
