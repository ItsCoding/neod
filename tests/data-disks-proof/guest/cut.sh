#!/bin/bash
# Stands in front of a program of the guest (the real one is beside it as <name>.real) so that the proof can cut the power at one exact call.
# Without /run/neo-proof (a normal start, or a unit that may not write there) it only hands over. /run is memory: after a cut nothing is cut again.
#   /run/neo-proof/calls   every call so far, one line each
#   /run/neo-proof/at      "<number> before|during|after": at that call it says so in /run/neo-proof/hit and waits for the end
real="$0.real"
d=/run/neo-proof
# by its own name: mke2fs goes by the name it is called by
[ -w "$d" ] || exec -a "$0" "$real" "$@"
exec 9>>"$d/lock" && flock 9
n=$(($(wc -l <"$d/calls" 2>/dev/null || echo 0) + 1))
printf '%s %s %s\n' "$n" "${0##*/}" "$*" >>"$d/calls"
exec 9>&-
read -r at when <"$d/at" 2>/dev/null || at=0
if [ "$at" != "$n" ]; then exec -a "$0" "$real" "$@"; fi
hit() {
	touch "$d/hit"
	sleep 3000
}
case "$when" in
before) hit ;;
during)
	(exec -a "$0" "$real" "$@") <&0 &
	sleep "0.0$((RANDOM % 9 + 1))"
	hit
	;;
after)
	(exec -a "$0" "$real" "$@")
	code=$?
	echo "exit $code" >>"$d/calls-end"
	hit
	;;
esac
