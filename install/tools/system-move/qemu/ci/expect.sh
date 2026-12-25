#!/usr/bin/env bash
# expect.sh SCENARIO LOG [LIST]: every check that the list (ci/expected.txt) names for SCENARIO is in LOG as a PASS line of its own. Prints one CHECK FAIL line
# for each that is not there and exits 1; exits 1 too for a scenario the list does not know: a proof that states nothing proves nothing.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scenario="${1:?scenario}"
log="${2:?log}"
list="${3:-$HERE/expected.txt}"
[ -r "$log" ] && [ -r "$list" ] || { echo "CHECK FAIL $scenario the log or the list of expected checks cannot be read"; exit 1; }
# the list is read first (part=list), then the log
awk -v scenario="$scenario" '
	function need(item, re) { n++; items[n] = item; res[n] = re }
	part == "list" {
		if ($0 ~ /^#/ || $0 == "") next
		rest = $0
		sub(/^[^ ]+ +[^ ]+ +/, "", rest)
		if ($1 == "set") { size[$2]++; sets[$2, size[$2]] = rest }
		else if ($1 != scenario) next
		else if ($2 == "use") {
			if (!($3 in size)) { printf "CHECK FAIL %s the list uses a set it does not define: %s\n", scenario, $3; bad = 1 }
			for (i = 1; i <= size[$3]; i++) need($4, sets[$3, i])
		} else need($2, rest)
		next
	}
	/^CHECK PASS / {
		m++
		text = $0
		sub(/^CHECK PASS [^ ]+ /, "", text)
		got_item[m] = $3
		got[m] = text
	}
	END {
		if (n == 0) { printf "CHECK FAIL %s there is no list of expected checks for this scenario\n", scenario; exit 1 }
		for (i = 1; i <= n; i++) {
			found = 0
			for (j = 1; j <= m && !found; j++)
				if (!used[j] && got_item[j] == items[i] && got[j] ~ ("^" res[i])) { used[j] = 1; found = 1 }
			if (!found) { printf "CHECK FAIL %s a check that has to pass is missing: %s /%s/\n", scenario, items[i], res[i]; bad = 1 }
		}
		exit bad
	}
' part=list "$list" part=log "$log"
