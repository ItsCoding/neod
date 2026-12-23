#!/bin/bash
# E9, after the proof: the owner's ssh keys come back and the unlock environment is rebuilt (a repair the owner would do: sudo neo-preboot refresh --now).
set -u
if [ -f /var/tmp/e9-authorized_keys.keep ]; then
	cp -p /var/tmp/e9-authorized_keys.keep /etc/neo/preboot/authorized_keys
	rm -f /var/tmp/e9-authorized_keys.keep
	pass E9 "the keys are back"
fi
out="$(/usr/local/sbin/neo-preboot refresh --now 2>&1)"
code=$?
info E9 "neo-preboot refresh --now: exit $code: $(printf '%s' "$out" | tail -n 3 | tr '\n' ' ' | head -c 300)"
[ "$code" = 0 ] && pass E9 "the repair (refresh --now) works" || fail E9 "the repair failed: exit $code"
check="$(cat /var/lib/neo-preboot/check.json 2>/dev/null)"
expect_match E9 "after the repair check.json is ok again" '"ok": *true' "$check"
printf '%s' "$check" | grep -q 'unlock-build' && fail E9 "check.json still holds the failed build after the repair" || pass E9 "the failed build is gone from check.json"
