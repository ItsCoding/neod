#!/bin/bash
# G14: erasing the old system disk with the real helper (apps/server/src/helper/system-move-erase.ts) on a virtual disk. Run in the guest as root on a finished move
# (the new system runs, the old disk is attached and held back). The record keeps the old disk for 7 days: first the refusal, then the guest clock goes 8 days on.
#   neoapi: disk.drives (the record and the drives), disk.systemMove.plan (refused, then the methods), auth.confirm + disk.systemMove.erase (the sign-in confirmation and
#   the typed device name), the job, and what is left on the disk.
set -u
API=(/opt/neo/node/bin/node /root/harness/neoapi.mjs)
PW="an owner password for the dry runs"
here="$(dirname "$0")"
digest="/var/tmp/drive-digest.mjs"
[ -f "$digest" ] || digest="$here/drive-digest.mjs"
login() { "${API[@]}" login "$PW" >/dev/null 2>&1 || fail G14 "neoapi login failed"; }
drives() { "${API[@]}" query disk.drives 2>&1; }
login
list="$(drives)"
old="$(printf '%s' "$list" | jq -r '.systemMove.oldDriveId // empty')"
state="$(printf '%s' "$list" | jq -c '.systemMove')"
info G14 "disk.drives systemMove: $state"
[ -n "$old" ] || { fail G14 "disk.drives names no old drive (systemMove.oldDriveId)"; exit 0; }
drive="$(printf '%s' "$list" | jq -c --arg id "$old" '.drives[] | select(.id==$id)')"
serial="$(printf '%s' "$drive" | jq -r .serial)"
tableId="$(printf '%s' "$drive" | jq -r '.tableId // ""')"
path="$(printf '%s' "$drive" | jq -r .path)"
name="${path#/dev/}"
# with no device every later count of what is left would read 0
[ -b "$path" ] || { fail G14 "the old drive has no block device: '$path'"; exit 0; }
efibootmgr 2>/dev/null | grep 'neod old disk' >/dev/null && pass G14 "the firmware entry of the old disk is there before the erase" || fail G14 "no firmware entry 'neod old disk' before the erase"
args="$(jq -nc --arg id "$old" --arg s "$serial" --arg t "$tableId" '{driveId:$id,serial:$s,tableId:$t}')"
r="$("${API[@]}" query disk.systemMove.plan "$args" 2>&1 | head -c 600)"
info G14 "the plan inside the keep period: $r"
expect_match G14 "inside the keep period the erase is refused" 'The old system disk is the way back until [0-9]{4}-' "$r"
# the clock: 8 days on (neod and the helper read the same clock; sessions are made again)
timedatectl set-ntp false 2>/dev/null || true
date -s "+8 days" >/dev/null
info G14 "the guest clock is now $(date -u +%F)"
sleep 3
login
list="$(drives)"
info G14 "disk.drives after the keep period: $(printf '%s' "$list" | jq -c '.systemMove')"
r="$("${API[@]}" query disk.systemMove.plan "$args" 2>&1 | head -c 800)"
info G14 "the plan after the keep period: $r"
expect_match G14 "after the keep period the plan lists methods" '"methods"' "$r"
drive="$(printf '%s' "$list" | jq -c --arg id "$old" '.drives[] | select(.id==$id)')"
expect="$(printf '%s' "$drive" | /opt/neo/node/bin/node "$digest")"
# a wrong typed name is refused first
"${API[@]}" mutate auth.confirm "$(jq -nc --arg p "$PW" '{password:$p}')" >/dev/null 2>&1 || fail G14 "auth.confirm failed"
bad="$("${API[@]}" mutate disk.systemMove.erase "$(jq -nc --arg id "$old" --arg s "$serial" --arg t "$tableId" --arg e "$expect" '{driveId:$id,serial:$s,tableId:$t,expect:$e,confirm:"sdz"}')" 2>&1 | head -c 400)"
expect_match G14 "a wrong typed name is refused" "Type $name to confirm" "$bad"
"${API[@]}" mutate auth.confirm "$(jq -nc --arg p "$PW" '{password:$p}')" >/dev/null 2>&1 || fail G14 "auth.confirm failed"
res="$("${API[@]}" mutate disk.systemMove.erase "$(jq -nc --arg id "$old" --arg s "$serial" --arg t "$tableId" --arg e "$expect" --arg n "$name" '{driveId:$id,serial:$s,tableId:$t,expect:$e,confirm:$n}')" 2>&1)"
id="$(printf '%s' "$res" | grep -Eo '"jobId":"[^"]+"' | head -n 1 | cut -d'"' -f4)"
if [ -z "$id" ]; then fail G14 "the erase did not start: $(printf '%s' "$res" | head -c 400)"; exit 0; fi
view="$("${API[@]}" job "$id" 3300 2>&1 | head -c 3000)"
info G14 "the erase job: $(printf '%s' "$view" | tr '\n' ' ' | head -c 600)"
expect_match G14 "the erase job succeeded" '"state": *"succeeded"' "$view"
# what is left
parts="$(lsblk -no NAME "$path" 2>/dev/null | tail -n +2 | wc -l)"
expect_eq G14 "the old disk has no partitions left" 0 "$parts"
sig="$(wipefs "$path" 2>/dev/null | wc -l)"
expect_eq G14 "no file system or table signature is left on the old disk" 0 "$sig"
nonzero="$(head -c 4194304 "$path" | tr -d '\000' | wc -c | tr -d ' ')"
expect_eq G14 "the first 4 MiB of the old disk read back as zeros" 0 "$nonzero"
entries="$(efibootmgr 2>/dev/null)"
[ -n "$entries" ] && ! grep 'neod old disk' <<<"$entries" >/dev/null && pass G14 "the firmware entry of the old disk is gone" || fail G14 "the firmware entry 'neod old disk' is still there, or efibootmgr did not answer"
rec="$(jq -c '{role,state,erase}' /etc/neo/system-move.json 2>/dev/null)"
info G14 "the record: $rec"
expect_match G14 "the record says erased" '"state":"erased"' "$rec"
