#!/usr/bin/env bash
# Spike S7 (Mac side): a power cut DELAY seconds into resize2fs. prep -> bg resize2fs -> sleep -> run.sh kill -> restart -> e2fsck as found, e2fsck -fy, manifest.
#   mac-s7-cut.sh DELAY
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
Q="$HERE/.."
d="${1:?delay}"
LOG="$HOME/git/neo-os/.superpowers/sdd/preboot/spike-logs/s7-cut-$d.log"
: >"$LOG"
bash "$Q/vmssh.sh" s6 --script "$HERE/s7.sh" prep >>"$LOG" 2>&1
bash "$Q/vmssh.sh" s6 --script "$HERE/s7.sh" bg >>"$LOG" 2>&1
sleep "$d"
echo "--- resize2fs log at the cut:" >>"$LOG"
bash "$Q/vmssh.sh" s6 'sudo tr "\r" "\n" </root/s7-resize.log | tail -3' >>"$LOG" 2>&1 || true
bash "$Q/run.sh" kill s6 >>"$LOG" 2>&1
sleep 2
bash "$HERE/mac-vm.sh" s6 >>"$LOG" 2>&1
bash "$Q/run.sh" wait-ssh s6 900 >>"$LOG" 2>&1
echo "--- after the power cut ($d s into the resize):" >>"$LOG"
bash "$Q/vmssh.sh" s6 --script "$HERE/s7.sh" after >>"$LOG" 2>&1 || true
echo done >>"$LOG"
