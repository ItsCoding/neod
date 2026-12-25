#!/usr/bin/env bash
# Spike S6 (Mac side): power cut DELAY seconds into `reencrypt --init-only` (MODE=init) or into the online `--resume-only` pass (MODE=resume), from the checkpoint base4
# (4 GiB partition, 1 GiB planted data, ext4 already shrunk by 32 MiB; made by mac-s6-base.sh).
#   mac-s6-cut.sh MODE DELAY
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
Q="$HERE/.."
QC="${NEO_QEMU_CACHE:-$HOME/git/neo-os/.superpowers/qemu-cache}"
D="$QC/disks"
mode="${1:?init|resume}"
d="${2:?delay}"
LOG="$HOME/git/neo-os/.superpowers/sdd/preboot/spike-logs/s6-cut-$mode-$d.log"
: >"$LOG"
bash "$Q/run.sh" stop s6 --wait 60 >/dev/null 2>&1 || true
rm -f "$D/vm-s6-scratch.qcow2"
cp -c "$D/base4-scratch.qcow2" "$D/vm-s6-scratch.qcow2"
bash "$HERE/mac-vm.sh" s6 >>"$LOG" 2>&1
bash "$Q/run.sh" wait-ssh s6 900 >>"$LOG" 2>&1
case "$mode" in
init)
	bash "$Q/vmssh.sh" s6 --script "$HERE/s6-exp.sh" init >>"$LOG" 2>&1 &
	;;
resume)
	bash "$Q/vmssh.sh" s6 --script "$HERE/s6-exp.sh" init >>"$LOG" 2>&1
	bash "$Q/vmssh.sh" s6 --script "$HERE/s6-exp.sh" open >>"$LOG" 2>&1
	bash "$Q/vmssh.sh" s6 --script "$HERE/s6-exp.sh" resume >>"$LOG" 2>&1
	;;
esac
sleep "$d"
echo "--- progress at the cut:" >>"$LOG"
bash "$Q/vmssh.sh" s6 'sudo tail -c 200 /root/reenc.log' >>"$LOG" 2>&1 || true
bash "$Q/run.sh" kill s6 >>"$LOG" 2>&1
wait || true
sleep 2
bash "$HERE/mac-vm.sh" s6 >>"$LOG" 2>&1
bash "$Q/run.sh" wait-ssh s6 900 >>"$LOG" 2>&1
echo "--- after the power cut ($mode, $d s):" >>"$LOG"
bash "$Q/vmssh.sh" s6 --script "$HERE/s6-after.sh" >>"$LOG" 2>&1 || true
echo done >>"$LOG"
