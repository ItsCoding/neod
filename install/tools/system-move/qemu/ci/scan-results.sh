#!/usr/bin/env bash
# Looks through what a CI job is about to upload ($NEO_M5_RESULTS) for what must never be published: the harness's test disk password, a recovery key in the
# plain (eight groups of seven base32 characters), a private key block. The first two are test values of a throw-away disk, but a log that holds them is a bug
# of the scenario (the plan: passwords never on argv, never in a log). Exit 1 when something is found; it prints the file and the kind, never the text.
set -uo pipefail
: "${NEO_M5_RESULTS:?}"
[ -d "$NEO_M5_RESULTS" ] || { echo "nothing to scan"; exit 0; }
bad=0
check() { # label regex
	local label="$1" pat="$2" hits
	hits="$(grep -rlaE -e "$pat" "$NEO_M5_RESULTS" 2>/dev/null | head -n 5)"
	if [ -n "$hits" ]; then
		echo "::error::the results hold $label in: $hits"
		bad=1
	fi
}
check "the test disk password" 'a disk password for the qemu proofs'
check "the wrong test password" 'this is not the disk password'
check "a recovery key" '[A-Z2-7]{7}(-[A-Z2-7]{7}){7}'
check "a private key" 'BEGIN [A-Z ]*PRIVATE KEY'
[ "$bad" = 0 ] && echo "scan: nothing that must stay private"
exit "$bad"
