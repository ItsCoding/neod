#!/bin/bash
# Item 89: a real sshd and `Match LocalAddress` / `Match LocalPort` blocks that override AuthorizedKeysFile. state_lock_sshd_problems asks `sshd -T -C user=,host=,addr=`; does that see a
# block that matches on the LOCAL address? Run on a host whose sshd drop-in of the state lock is in place (the old layout or the converted host). Prints CHECK lines.
set -u
# shellcheck source=/dev/null
. "${LIB:-/home/user/neo/install/lib.sh}"
addr="${ADDR:-10.0.2.15}"
d=/etc/ssh/sshd_config.d/00-zz-e3b-test.conf
cleanup() { rm -f "$d"; }
trap cleanup EXIT
info 89 "sshd drops: $(ls /etc/ssh/sshd_config.d | tr '\n' ' ')"
out="$(state_lock_sshd_problems user "$addr" 2>&1)"
expect_empty 89 "no problem reported before the test block" "$out"
cat >"$d" <<EOF
Match LocalAddress $addr
	AuthorizedKeysFile /etc/ssh/zz-other/%u
EOF
sshd -t 2>&1 | head -2
plain="$(sshd -T -C "user=user,host=localhost,addr=$addr" | grep -i '^authorizedkeysfile')"
withl="$(sshd -T -C "user=user,host=localhost,addr=$addr,laddr=$addr,lport=22" | grep -i '^authorizedkeysfile')"
info 89 "sshd -T -C addr only: $plain"
info 89 "sshd -T -C with laddr/lport: $withl"
out="$(state_lock_sshd_problems user "$addr" 2>&1)"
if [ -n "$out" ]; then pass 89 "a Match LocalAddress block that overrides AuthorizedKeysFile is caught: $(printf '%s' "$out" | head -c 160)"; else fail 89 "a Match LocalAddress block that overrides AuthorizedKeysFile is NOT caught (sshd -T -C needs laddr=)"; fi
cat >"$d" <<EOF
Match LocalPort 22
	AuthorizedKeysFile /etc/ssh/zz-other/%u
EOF
out="$(state_lock_sshd_problems user "$addr" 2>&1)"
if [ -n "$out" ]; then pass 89 "a Match LocalPort block that overrides AuthorizedKeysFile is caught"; else fail 89 "a Match LocalPort block that overrides AuthorizedKeysFile is NOT caught (sshd -T -C needs lport=)"; fi
cat >"$d" <<EOF
Match Address $addr
	AuthorizedKeysFile /etc/ssh/zz-other/%u
EOF
out="$(state_lock_sshd_problems user "$addr" 2>&1)"
if [ -n "$out" ]; then pass 89 "a Match Address block (the client's address) is caught"; else fail 89 "a Match Address block is not caught"; fi
cat >"$d" <<EOF
DenyUsers user
EOF
out="$(state_lock_sshd_problems user "$addr" 2>&1)"
if [ -n "$out" ]; then pass 89 "DenyUsers user is caught: $(printf '%s' "$out" | head -c 120)"; else info 89 "DenyUsers user is not reported by state_lock_sshd_problems (AllowUsers/AllowGroups only)"; fi
