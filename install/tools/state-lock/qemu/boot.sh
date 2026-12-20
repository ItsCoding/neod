#!/usr/bin/env bash
# Presets for run.sh (the disks are the current ones under $QC/disks: nuc.qcow2, usb.qcow2, nas.qcow2):
#   boot.sh nas                      the NFS "NAS" (listens for the NUC's second NIC; start it first and keep it running)
#   boot.sh neo-host                      the NUC from its own disk, with the USB disk and the NAS segment
#   boot.sh live [ISO]               the NUC from the live ISO (scripted: root shell on the serial console), with the USB disk, a spare disk, the NAS segment
#   boot.sh stick [ISO]              like live, but through the ISO's own bootloader (UEFI), as a real stick boots
#   boot.sh nuc-nousb                the NUC without the USB disk
# Extra options go to run.sh start (for example --fresh-vars, --smp 2).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
D="$QC/disks"
what="${1:?nas|neo-host|live|stick|nuc-nousb}"
shift
case "$what" in
nas)
	bash "$HERE/run.sh" start nas --disk "$D/nas.qcow2" --smp 2 --mem 1536 --ssh-port 2223 --https-port 8444 --http-port 8082 --lan listen:5577 --lan-mac 52:54:00:77:00:01 "$@"
	sleep 10
	;;
neo-host)
	bash "$HERE/run.sh" start neo-host --disk "$D/nuc.qcow2" --usb "$D/usb.qcow2" --lan connect:5577 --lan-mac 52:54:00:77:00:02 "$@"
	;;
nuc-nousb)
	bash "$HERE/run.sh" start neo-host --disk "$D/nuc.qcow2" --lan connect:5577 --lan-mac 52:54:00:77:00:02 "$@"
	;;
live | stick)
	iso="$(ls -t "$QC"/iso/neo-convert-*.iso | head -n 1)"
	case "${1:-}" in "" | --*) ;; *) iso="$1"; shift ;; esac
	# a spare disk (for the refusal scenarios) is attached when $QC/disks/other.qcow2 exists
	extra=()
	[ ! -f "$QC/iso/hot.iso" ] || extra+=(--hot "$QC/iso/hot.iso")
	[ ! -f "$D/other.qcow2" ] || extra=(--extra "$D/other.qcow2")
	if [ "$what" = live ]; then
		bash "$HERE/run.sh" start neo-host --disk "$D/nuc.qcow2" --usb "$D/usb.qcow2" ${extra[@]+"${extra[@]}"} --iso "$iso" --direct-iso --lan connect:5577 --lan-mac 52:54:00:77:00:02 "$@"
	else
		bash "$HERE/run.sh" start neo-host --disk "$D/nuc.qcow2" --usb "$D/usb.qcow2" ${extra[@]+"${extra[@]}"} --iso "$iso" --boot-iso --lan connect:5577 --lan-mac 52:54:00:77:00:02 "$@"
	fi
	;;
*) die "unknown preset $what" ;;
esac
