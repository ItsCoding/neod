#!/bin/bash
# Item 66 (second half): how long the Home item "no new header backup" stays after `neo-unlock header-backup` removed the marker (the watch runs every 10 minutes). Prints CHECK lines.
set -u
API="/opt/neo/node/bin/node /root/harness/neoapi.mjs"
$API login 'an owner password for the dry runs' >/dev/null || { fail 66 "cannot sign in to neo"; exit 1; }
t=0
while [ "$t" -lt 780 ]; do
	a="$($API query attention.list | head -c 800)"
	if ! printf '%s' "$a" | grep -qi 'header'; then pass 66 "the header item cleared by itself after about $t s more (the watch runs every 10 minutes)"; exit 0; fi
	sleep 30
	t=$((t + 30))
done
fail 66 "the header item was still on Home 13 minutes later"
