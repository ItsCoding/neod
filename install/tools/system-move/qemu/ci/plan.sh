#!/usr/bin/env bash
# Prints the matrix of the scenario jobs as JSON for the workflow: {"include":[{"group":"p","scenarios":"p1 p2"}]}.
#   plan.sh [GROUPS|SCENARIOS...]   no argument: every group. A word that is a group name picks that group; any other word is run as one scenario in the group "adhoc".
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
want=("$@")
out="" adhoc=""
while IFS= read -r line; do
	case "$line" in '#'* | '') continue ;; esac
	group="${line%%:*}"
	scen="${line#*: }"
	if [ "${#want[@]}" = 0 ]; then
		pick=1
	else
		pick=0
		for w in "${want[@]}"; do [ "$w" = "$group" ] && pick=1; done
	fi
	[ "$pick" = 0 ] || out="$out${out:+,}{\"group\":\"$group\",\"scenarios\":\"$scen\"}"
done <"$HERE/groups.txt"
for w in "${want[@]+"${want[@]}"}"; do
	grep -q "^$w:" "$HERE/groups.txt" || adhoc="$adhoc${adhoc:+ }$w"
done
[ -z "$adhoc" ] || out="$out${out:+,}{\"group\":\"adhoc\",\"scenarios\":\"$adhoc\"}"
printf '{"include":[%s]}\n' "$out"
