#!/bin/bash
# Phase 1, step 3 of the visit checklist: prepare-usb.sh against the virtual USB disk (/dev/sdb). The answers come from stdin like on a terminal:
# the serial, the new password twice, the "stop neo" phrase. Extra arguments go to prepare-usb.sh (--refresh, --ready-for-visit, ...).
# The password of the dry runs is in PW below; the same one is typed at the live console later.
set -uo pipefail
PW='dry run password one 2026'
cd /home/user/neo
start=$(date +%s)
if printf '%s\n' "$@" | grep -q -- --refresh; then
	printf '%s\n' "$PW" "stop neo" | bash install/tools/state-lock/prepare-usb.sh --usb /dev/sdb "$@" 2>&1 | tail -60
else
	printf '%s\n' NEOUSB000001 "$PW" "$PW" "stop neo" | bash install/tools/state-lock/prepare-usb.sh --usb /dev/sdb "$@" 2>&1 | tail -60
fi
echo "phase 1 rc=${PIPESTATUS[1]} seconds=$(( $(date +%s) - start ))"
