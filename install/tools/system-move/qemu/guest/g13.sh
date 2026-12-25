#!/bin/bash
# G13: one failing program through `systemd-run --pipe` as the root helper starts it (apps/server/src/helper/preboot.ts, unit()): its error text and its exit code
# come back. Run in the guest as root, on a host that has preboot encryption (the refresh job calls /usr/local/sbin/neo-preboot).
#  1. the same systemd-run line as the helper, with a program that writes to stdout and stderr and exits 3: the caller sees both texts and the code 3
#  2. the real chain: neod's "Rebuild now" (encryption.refresh) with neo-preboot replaced by that failing program: the job says it failed and carries the text
set -u
PB=/usr/local/sbin/neo-preboot
API=(/opt/neo/node/bin/node /root/harness/neoapi.mjs)
# not under /tmp or /var/tmp: the unit has PrivateTmp=yes and would not see the file (exit 203)
FAIL=/usr/local/sbin/g13-fail.sh
cat >"$FAIL" <<'EOT'
#!/bin/sh
echo "g13 text on stdout"
echo "g13 error text on stderr" >&2
exit 3
EOT
chmod 0755 "$FAIL"
out="$(systemd-run --no-ask-password --quiet --pipe --collect --unit=neo-preboot-g13-test --description='neod preboot operation' --property=NoNewPrivileges=yes --property=PrivateNetwork=yes --property=PrivateTmp=yes --property=RuntimeMaxSec=60 --property=StandardError=inherit -- "$FAIL" 2>&1)"
code=$?
expect_eq G13 "the exit code of the failing program comes back through systemd-run --pipe" 3 "$code"
expect_match G13 "its standard output comes back" 'g13 text on stdout' "$out"
expect_match G13 "its error text comes back (StandardError=inherit)" 'g13 error text on stderr' "$out"
# the real chain: neod's own "Rebuild now"
"${API[@]}" login "an owner password for the dry runs" >/dev/null 2>&1 || fail G13 "neoapi login failed"
# "Rebuild now" is a critical step: it wants the sign-in confirmed
"${API[@]}" mutate auth.confirm "$(jq -nc --arg p "an owner password for the dry runs" '{password:$p}')" >/dev/null 2>&1 || fail G13 "auth.confirm failed"
# $PB is a link to the installed copy (stage 80): the file behind it is swapped. Writing to the link and moving a copy over it left a tool that could not
# find its library.
real="$(readlink -f "$PB")"
cp -p "$real" "$real.g13-real"
cp "$FAIL" "$real"
chmod 0755 "$real"
res="$("${API[@]}" mutate encryption.refresh '{}' 2>&1)"
id="$(printf '%s' "$res" | grep -Eo '"jobId":"[^"]+"' | head -n 1 | cut -d'"' -f4)"
if [ -n "$id" ]; then
	view="$("${API[@]}" job "$id" 300 2>&1 | head -c 4000)"
	info G13 "the job: $(printf '%s' "$view" | tr '\n' ' ' | head -c 700)"
	expect_match G13 "the refresh job failed" '"state": *"failed"' "$view"
	expect_match G13 "the job carries the program's error text" 'g13 error text on stderr|g13 text on stdout' "$view"
else
	fail G13 "the refresh did not start: $res"
fi
mv -f "$real.g13-real" "$real"
rm -f "$FAIL"
if said="$("$PB" status 2>&1)"; then pass G13 "neo-preboot is back in place and answers"; else fail G13 "neo-preboot status after the restore: exit $?: $(printf '%s' "$said" | tail -n 3 | tr '\n' '|' | head -c 300)"; fi
