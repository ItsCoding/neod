#!/bin/bash
# Items 87 and 122 with the real functions of phase 1 and phase 2 (conv_host_preflight is phase 1's check, conv_swap_problems is called by phase 1's layout check and by convert.sh): a bind target
# on its own file system is named and refused, a swap partition is refused and a swap file is not. Run on the booted old-layout host. Prints CHECK lines.
set -u
T="${TOOLS:-/home/user/neo/install/tools/state-lock}"
LIST="${LIST:-/home/user/neo/install/state-lock/binds.list}"
# shellcheck source=/dev/null
. "$T/common.sh"
mkdir -p /srv/stacks
mount -t tmpfs none /srv/stacks
out="$(conv_host_preflight "$LIST" "$T" 2>&1)"
rc=$?
umount /srv/stacks
if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -q '/srv/stacks is on its own file system'; then
	pass 87 "a bind target on its own file system: conv_host_preflight returns $rc and says: $(printf '%s' "$out" | grep 'own file system' | head -1 | cut -c1-200)"
else
	fail 87 "a separate file system at /srv/stacks was not refused (rc $rc): $(printf '%s' "$out" | tail -3 | tr '\n' '|' | cut -c1-300)"
fi
out="$(conv_host_preflight "$LIST" "$T" 2>&1)"
info 87 "the same preflight without the extra mount: rc $? ($(printf '%s' "$out" | head -2 | tr '\n' '|' | cut -c1-200))"
f=/var/tmp/fstab-swap-test
{
	echo 'UUID=1234-abcd / ext4 defaults 0 1'
	echo 'UUID=aaaa-bbbb none swap sw 0 0'
} >"$f"
out="$(conv_swap_problems "$f")"
if [ -n "$out" ]; then pass 122 "a swap partition (UUID= in fstab) is refused: $(printf '%s' "$out" | head -1 | cut -c1-200)"; else fail 122 "a swap partition by UUID was not refused"; fi
{
	echo 'LABEL=swap none swap sw 0 0'
} >"$f"
[ -n "$(conv_swap_problems "$f")" ] && pass 122 "a swap partition by LABEL= is refused" || fail 122 "LABEL= swap not refused"
{
	echo '/dev/sda3 none swap sw 0 0'
} >"$f"
[ -n "$(conv_swap_problems "$f")" ] && pass 122 "a swap partition by device name is refused" || fail 122 "device swap not refused"
{
	echo '/swapfile none swap sw 0 0'
} >"$f"
expect_empty 122 "a swap file is fine" "$(conv_swap_problems "$f")"
rm -f "$f"
expect_empty 122 "this host's real fstab has no swap problem" "$(conv_swap_problems /etc/fstab)"
