#!/bin/bash
# Item 55 (second half), on a locked host with a damaged header and the copy in /run/hdr.enc: restore-header with the recovery key. The recovery key is in /run/rk.txt.
set -u
KEY="$(cat /run/rk.txt)"
part="$(blkid -t PARTLABEL=neo-state -o device | head -1)"
[ -n "$part" ] || { fail 55 "no neo-state partition (blkid needs the label from the header? PARTLABEL is the GPT's)"; exit 1; }
out="$(printf '%s\n%s\n' "$KEY" RESTORE | neo-unlock restore-header /run/hdr.enc --stdin 2>&1)"
rc=$?
printf '%s\n' "$out" | tail -6
if [ "$rc" -eq 0 ]; then pass 55 "restore-header with the recovery key put the header back"; else fail 55 "restore-header rc=$rc: $(printf '%s' "$out" | tail -2 | tr '\n' '|')"; fi
if cryptsetup isLuks "$part" 2>/dev/null; then pass 55 "the partition is a LUKS volume again"; else fail 55 "not LUKS after the restore"; fi
