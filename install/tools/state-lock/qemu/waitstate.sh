#!/usr/bin/env bash
# Waits until the lock page's /status no longer says "starting" or "checking" (or the page is gone, which is what a finished unlock looks like), and
# prints the last answer and the seconds it took.
#   waitstate.sh [SECONDS=1800] [PORT=8443]
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
max="${1:-1800}"
port="${2:-8443}"
t=0
s=""
while [ "$t" -lt "$max" ]; do
	s="$(bash "$HERE/lockpage.sh" status "$port" 2>&1 | head -c 300)"
	case "$s" in
	*starting* | *checking*) ;;
	*) break ;;
	esac
	sleep 10
	t=$((t + 10))
done
echo "state after $t s: ${s:-<no answer>}"
