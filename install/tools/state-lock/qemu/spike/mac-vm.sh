#!/usr/bin/env bash
# Spike (Mac side): start presets of the two spike VMs. Overlays on spike-base.qcow2 (Debian 13 + the spike packages) live under $QC/disks.
#   mac-vm.sh a-main          VM "a": the SATA disk (vm-a.qcow2) + the empty NVMe disk, ssh 2222, lock page 8443, unlock-ssh 2224
#   mac-vm.sh a-nvme [VARS]   VM "a" with NO SATA disk: boots from the NVMe disk only (a fresh UEFI variable store, like an NVRAM reset)
#   mac-vm.sh s6              VM "s6": its own SATA overlay + a 40 GiB scratch disk as an extra disk (/dev/sdb), ssh 2322
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
Q="$HERE/.."
QC="${NEO_QEMU_CACHE:-$HOME/git/neo-os/.superpowers/qemu-cache}"
D="$QC/disks"
case "${1:?preset}" in
a-main)
	bash "$Q/run.sh" start a --sata --disk "$D/vm-a.qcow2" --nvme "$D/vm-a-nvme.qcow2" --smp 4 --mem 4096 --fwd 2224:2222 --fresh-vars
	;;
a-nvme)
	vars="${2:-$QC/run/a-nvram-reset.fd}"
	rm -f "$vars"
	bash "$Q/run.sh" start a --no-main --nvme "$D/vm-a-nvme.qcow2" --smp 4 --mem 4096 --fwd 2224:2222 --vars "$vars"
	;;
s6)
	bash "$Q/run.sh" start s6 --sata --disk "$D/vm-s6.qcow2" --extra "$D/vm-s6-scratch.qcow2" --smp 3 --mem 3072 --ssh-port 2322 --https-port 8543 --http-port 8180
	;;
*) echo "unknown preset" >&2; exit 1 ;;
esac
