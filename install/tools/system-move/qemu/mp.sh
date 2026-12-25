#!/usr/bin/env bash
# Sets the status of one line of ../MUST-PROVE.md:  mp.sh ITEM PASS|FAIL|NOT-RUN EVIDENCE [NOTE]
# The date is today (UTC), the commit is HEAD of this worktree. EVIDENCE is a log file name in the report folder (m5/logs) or a short pointer; the optional
# note is appended to the line's text after " :: ". Nothing else of the file changes.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FILE="$HERE/../MUST-PROVE.md"
item="${1:?item}"
status="${2:?PASS|FAIL|NOT-RUN}"
evidence="${3:?evidence}"
note="${4:-}"
case "$status" in
PASS | FAIL) ;;
NOT-RUN) status="NOT RUN" ;;
*)
	echo "status must be PASS, FAIL or NOT-RUN" >&2
	exit 2
	;;
esac
commit="$(git -C "$HERE" rev-parse --short HEAD)"
today="$(date -u +%Y-%m-%d)"
tmp="$(mktemp)"
awk -v item="$item" -v st="$status" -v d="$today" -v c="$commit" -v ev="$evidence" -v note="$note" '
	function trim(s) { gsub(/^ +| +$/, "", s); return s }
	BEGIN { FS = "|" }
	{
		if (NF >= 8 && trim($2) == item) {
			f[2] = item; f[3] = st; f[4] = d; f[5] = c; f[6] = ev; f[7] = trim($7)
			if (note != "") f[7] = f[7] " :: " note
			line = "|"
			for (i = 2; i <= 7; i++) line = line " " f[i] " |"
			print line
			found = 1
			next
		}
		print
	}
	END { if (!found) exit 3 }
' "$FILE" >"$tmp" || {
	rm -f "$tmp"
	echo "no line for $item" >&2
	exit 3
}
cat "$tmp" >"$FILE"
rm -f "$tmp"
