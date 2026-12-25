#!/usr/bin/env bash
# Spike S6 (Mac side): makes the checkpoint base4 = a 4 GiB partition with 1 GiB planted data and the ext4 shrunk by 32 MiB, scratch disk of the guest "s6".
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
Q="$HERE/.."
QC="${NEO_QEMU_CACHE:-$HOME/git/neo-os/.superpowers/qemu-cache}"
D="$QC/disks"
bash "$Q/vmssh.sh" s6 --script "$HERE/s6-prep.sh" 4 1
bash "$Q/vmssh.sh" s6 --script "$HERE/s6-exp.sh" shrink
bash "$Q/run.sh" stop s6 --wait 90
rm -f "$D/base4-scratch.qcow2"
cp -c "$D/vm-s6-scratch.qcow2" "$D/base4-scratch.qcow2"
echo "checkpoint base4 made: $(du -sh "$D/base4-scratch.qcow2" | cut -f1)"
