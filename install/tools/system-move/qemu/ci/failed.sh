#!/usr/bin/env bash
# Says which scenarios of a finished run of the workflow have to run again: those with a FAIL line, a non-zero exit, or no result at all (the job was cancelled
# or died before it). Prints the command that starts exactly these on the base image of that run (no rebuild).
#   failed.sh RUN_ID [BASE_KEY]      needs gh; BASE_KEY (preboot-proof-base-<16 hex>) when the run used another base than the one named in its plan job
set -euo pipefail
run="${1:?run id}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
gh run download "$run" -p 'preboot-proof-*' -D "$dir" 2>/dev/null || true
want=""
while IFS= read -r line; do
	case "$line" in '#'* | '') continue ;; esac
	group="${line%%:*}"
	for s in ${line#*: }; do
		sum="$dir/preboot-proof-$group/summary.md"
		if [ ! -f "$sum" ] || ! grep -q "^### $s: exit 0, [0-9]* pass, 0 fail" "$sum"; then want="$want${want:+ }$s"; fi
	done
done <"$HERE/groups.txt"
key="${2:-}"
[ -n "$key" ] || key="$(gh run view "$run" --log 2>/dev/null | grep -o 'base key: preboot-proof-base-[0-9a-f]*' | head -n 1 | sed 's/base key: //' || true)"
echo "to run again: ${want:-nothing}"
[ -z "$want" ] || echo "gh workflow run preboot-proof.yml --ref preboot-proof/m5 -f groups=\"$want\" ${key:+-f reuse_base=$key}"
