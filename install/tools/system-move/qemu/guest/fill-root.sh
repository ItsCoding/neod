#!/bin/bash
# P12: fills the root file system of the old disk until PERCENT of it is free is left (default 0: nothing free for the move to use), with fallocate (no writes
# to the disk image: the allocation is only metadata). Run in the guest as root. `fill-root.sh undo` removes the ballast again.
#   fill-root.sh [PERCENT_FREE]      fill-root.sh undo
ballast=/var/tmp/neo-m5-ballast
if [ "${1:-}" = undo ]; then
	rm -f "$ballast"
	pass fill "ballast removed"
	exit 0
fi
want="${1:-0}"
total_k="$(df -k --output=size / | tail -n 1 | tr -d ' ')"
avail_k="$(df -k --output=avail / | tail -n 1 | tr -d ' ')"
keep_k=$((total_k * want / 100))
take_k=$((avail_k - keep_k))
[ "$take_k" -gt 0 ] || { info fill "nothing to take: $((avail_k / 1024)) MiB free, wanted $((keep_k / 1024)) MiB free"; exit 0; }
fallocate -l "${take_k}K" "$ballast" 2>/dev/null || fallocate -l "$((take_k - 4096))K" "$ballast"
sync
pass fill "root filled: $(df -h --output=avail / | tail -n 1 | tr -d ' ') free of $(df -h --output=size / | tail -n 1 | tr -d ' ')"
