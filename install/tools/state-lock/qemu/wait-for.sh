#!/usr/bin/env bash
# Waits until a file contains a regex (a build log, a serial log): wait-for.sh FILE REGEX [SECONDS]. Exit 0 found, 1 timeout.
set -u
f="${1:?file}"
re="${2:?regex}"
limit="${3:-600}"
t=0
until grep -aEq "$re" "$f" 2>/dev/null; do
	[ "$t" -lt "$limit" ] || { echo "timeout after $limit s waiting for $re in $f"; exit 1; }
	sleep 3
	t=$((t + 3))
done
echo "found after $t s: $re"
