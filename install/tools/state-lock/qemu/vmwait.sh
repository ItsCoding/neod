#!/usr/bin/env bash
# Waits until a file INSIDE the guest contains a regex: vmwait.sh NAME FILE REGEX [SECONDS]. Exit 0 found, 1 timeout or the VM is gone.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
name="${1:?name}"
f="${2:?file}"
re="${3:?regex}"
limit="${4:-900}"
t=0
until vm_ssh "$name" sudo grep -aEq "'$re'" "$f" 2>/dev/null; do
	[ "$t" -lt "$limit" ] || { echo "timeout after $limit s waiting for $re in $f"; exit 1; }
	sleep 5
	t=$((t + 5))
done
echo "found after $t s: $re"
