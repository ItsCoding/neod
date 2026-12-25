#!/usr/bin/env bash
# Spike (Mac side): unlocks the locked VM "a" over the lock page (wrong password first, then the right one) and measures the hand-over. Appends to boot-LABEL-unlocked.log.
#   mac-unlock.sh LABEL
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
Q="$HERE/.."
label="${1:?label}"
LOG="$HOME/git/neo-os/.superpowers/sdd/preboot/spike-logs/boot-$label-unlocked.log"
: >"$LOG"
t0=$(date +%s)
echo "wrong password: $(curl -sk --max-time 60 -X POST -H 'content-type: application/json' -d '{"password":"nope-not-it-123456"}' -w ' http=%{http_code}' https://127.0.0.1:8443/unlock)" >>"$LOG"
echo "right password: $(curl -sk --max-time 120 -X POST -H 'content-type: application/json' -d '{"password":"spike-pw-0123456789"}' -w ' http=%{http_code}' https://127.0.0.1:8443/unlock)" >>"$LOG"
echo "unlock call returned after $(($(date +%s) - t0)) s" >>"$LOG"
t=0
until bash "$Q/vmssh.sh" a true >/dev/null 2>&1; do
	[ "$t" -lt 1500 ] || { echo "NO SSH after $t s" >>"$LOG"; exit 1; }
	sleep 5
	t=$((t + 5))
done
echo "ssh (sshd of the real system) answered $(($(date +%s) - t0)) s after the unlock call" >>"$LOG"
bash "$Q/vmssh.sh" a --script "$HERE/32-after-boot.sh" >>"$LOG" 2>&1 || echo "after-boot probe failed rc=$?" >>"$LOG"
echo done >>"$LOG"
