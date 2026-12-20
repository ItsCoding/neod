#!/usr/bin/env bash
# The record of the dry runs: one line per MUST-PROVE item and run, under $QC/results/results.tsv (outside the repository; the report is made from it).
#
#   results.sh add ITEM STATUS NOTE...    STATUS: pass | fixed | not-provable | fail | partial | open
#   results.sh show [ITEM]                the lines (all, or of one item)
#   results.sh tally                      the last status of every item
#   results.sh list                       markdown list of the last record of every item (pasted into MUST-PROVE.md)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
qc_mkdirs
F="$QC/results/results.tsv"
touch "$F"
cmd="${1:-show}"
shift || true
case "$cmd" in
add)
	item="${1:?item}"
	status="${2:?status}"
	shift 2
	case "$status" in pass | fixed | not-provable | fail | partial | open) ;; *) die "unknown status $status" ;; esac
	printf '%s\t%s\t%s\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$item" "$status" "$*" >>"$F"
	printf 'item %s: %s - %s\n' "$item" "$status" "$*"
	;;
show)
	if [ -n "${1:-}" ]; then awk -F'\t' -v i="$1" '$2 == i' "$F"; else cat "$F"; fi
	;;
list)
	# markdown list of the last record of every item, in item order (2b after 2): what is pasted into MUST-PROVE.md
	# the last record leads; the earlier records of the same item (other runs, a failure before a fix) follow as "Earlier: [status] note"
	awk -F'\t' 'seen[$2, $4]++ { next } { cnt[$2]++; st[$2, cnt[$2]] = $3; nt[$2, cnt[$2]] = $4 }
		END { for (i in cnt) { k = cnt[i]; n = i; sub(/b$/, ".5", n); line = sprintf("**%s** %s", st[i, k], nt[i, k]);
			if (k > 1) { line = line " Earlier: "; for (j = 1; j < k; j++) line = line "[" st[i, j] "] " nt[i, j] (j < k - 1 ? " / " : "") }
			printf "%s\t%s\t%s\n", n, i, line } }' "$F" | sort -n -k1,1 | awk -F'\t' '{ printf "- %s: %s\n", $2, $3 }'
	;;
tally)
	awk -F'\t' '{ last[$2] = $3 } END { for (i in last) c[last[i]]++; for (s in c) printf "%s %d\n", s, c[s] }' "$F" | sort
	;;
*) die "usage: results.sh add|show|list|tally" ;;
esac
