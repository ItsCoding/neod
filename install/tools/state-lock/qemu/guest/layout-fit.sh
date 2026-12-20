#!/bin/bash
# Item 106 on the booted old-layout host with the SCALED tools (target root 16 GiB, see scaled-tools.sh; $TOOLS): the state is larger than the target root. The data is made with
# fallocate (the guest's file system counts it as used, QEMU never writes it), then conv_layout_problems (the check phase 1 and phase 2 run) is asked directly. First 17 GiB of
# state: the root without its state still fits 16 GiB, so the layout is fit. Then 14 GiB of something that is NOT a state path: it must say it does not fit. Prints CHECK lines.
set -u
TOOLS="${TOOLS:-/tmp/scaled16}"
LIST="${LIST:-/home/user/neo/install/state-lock/binds.list}"
# shellcheck source=/dev/null
. "$TOOLS/common.sh"
info 106 "target root of these tools: $CONV_TARGET_ROOT_GIB GiB; the root uses $(df -BG --output=used / | tail -1 | tr -d ' ')"
cleanup() { rm -f /srv/stacks/zz-big-state /opt/zz-big-other; }
trap cleanup EXIT
fallocate -l 17G /srv/stacks/zz-big-state
state_kib="$(conv_state_kib "$LIST")"
info 106 "state is now $state_kib KiB ($((state_kib / 1024 / 1024)) GiB), the target root is $CONV_TARGET_ROOT_GIB GiB"
out="$(conv_layout_problems "$state_kib" 2>&1)"
rc=$?
if [ "$state_kib" -gt $((CONV_TARGET_ROOT_GIB * 1024 * 1024)) ] && [ "$rc" -eq 0 ]; then
	pass 106 "the state ($((state_kib / 1024 / 1024)) GiB) is larger than the target root ($CONV_TARGET_ROOT_GIB GiB) and the layout is reported fit: the state leaves the root before the shrink"
else
	fail 106 "state ${state_kib} KiB, target $CONV_TARGET_ROOT_GIB GiB, rc=$rc: $(printf '%s' "$out" | tr '\n' '|' | cut -c1-300)"
fi
fallocate -l 14G /opt/zz-big-other
out="$(conv_layout_problems "$state_kib" 2>&1)"
rc=$?
if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -q "does not fit in $CONV_TARGET_ROOT_GIB GiB"; then
	pass 106 "with 14 GiB outside the state paths the check says it does not fit: $(printf '%s' "$out" | head -1 | cut -c1-200)"
else
	fail 106 "no refusal with 14 GiB outside the state paths: rc=$rc $(printf '%s' "$out" | tr '\n' '|' | cut -c1-300)"
fi
