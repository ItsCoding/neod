#!/usr/bin/env bash
# The dry-run scenarios of MUST-PROVE, as steps that can be run one after the other (each one is what the E3b runs did by hand, in this order). Every step
# prints its transcript and records CHECK lines into $QC/results/results.tsv (results.sh). Nothing here touches the Mac's disks: the VMs get qcow2 files.
#
#   scenarios.sh setup                 download and verify the image, build the golden disks (setup.sh), the first VM provisioning is guest/provision-*.sh
#   scenarios.sh fresh                 new overlays on the provisioned images and both VMs up (NAS first)
#   scenarios.sh phase1 [--refresh]    S2: prep (swapfile, certificate, readable-root.sh) and prepare-usb.sh against the virtual USB disk
#   scenarios.sh checkpoint TAG        stop both VMs, clone the disks as TAG (disks.sh save)
#   scenarios.sh restore TAG           load a checkpoint and bring the NAS up
#   scenarios.sh refusals              S3: every refusal of convert.sh and rollback.sh on the live ISO (nothing changes)
#   scenarios.sh convert [HOT]         S3: boot the live ISO, optionally hot-sync the scripts, run convert.sh to the end (the guided steps answered from a file)
#   scenarios.sh locked                S4: boot the converted host, wait for ssh, run the locked checks
#   scenarios.sh unlock                S5: unlock through the lock page (curl), run the unlocked checks
#   scenarios.sh check-old             after a rollback: the old layout checks
#   scenarios.sh record LOG            turn the CHECK lines of a log into results
#
# Waiting is done by scripts (wait-for.sh, vmwait.sh, run.sh wait-ssh), never by chained sleeps.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
qc_mkdirs
R="bash $HERE/results.sh"

record() { # log
	local line status item text
	while IFS= read -r line; do
		case "$line" in
		"CHECK PASS "* | "CHECK FAIL "*)
			status="${line#CHECK }"
			status="${status%% *}"
			item="$(printf '%s' "$line" | awk '{ print $3 }')"
			text="${line#CHECK $status $item }"
			if [ "$status" = PASS ]; then $R add "$item" pass "$text" >/dev/null; else $R add "$item" fail "$text" >/dev/null; fi
			;;
		esac
	done <"$1"
	grep -c '^CHECK FAIL' "$1" || true
}

stop_all() {
	bash "$HERE/run.sh" stop neo-host --wait 300 >/dev/null || true
	bash "$HERE/run.sh" stop nas --wait 120 >/dev/null || true
}

cmd="${1:-}"
shift || true
case "$cmd" in
setup) bash "$HERE/setup.sh" "$@" ;;
fresh)
	stop_all
	bash "$HERE/disks.sh" fresh all
	bash "$HERE/boot.sh" nas
	bash "$HERE/boot.sh" neo-host --fresh-vars
	bash "$HERE/run.sh" wait-ssh neo-host 900
	;;
phase1)
	bash "$HERE/vmssh.sh" neo-host --put "$HERE/guest/fake-cert.sh" /home/user/harness/fake-cert.sh
	bash "$HERE/vmssh.sh" neo-host --script "$HERE/guest/prep-phase1.sh"
	bash "$HERE/vmssh.sh" neo-host --script "$HERE/guest/phase1-usb.sh" "$@"
	;;
checkpoint)
	stop_all
	bash "$HERE/disks.sh" save "${1:?tag}"
	;;
restore)
	stop_all
	bash "$HERE/disks.sh" load "${1:?tag}"
	bash "$HERE/boot.sh" nas
	;;
refusals)
	qemu-img create -q -f qcow2 "$QC/disks/other.qcow2" 2G
	bash "$HERE/run.sh" kill neo-host 2>/dev/null || true
	bash "$HERE/boot.sh" live --fresh-vars
	bash "$HERE/wait-for.sh" "$(vm_dir neo-host)/serial.log" 'system maintenance' 300
	expect "$HERE/console.exp" 3222 300 "$HERE/scripts/live-refusals.txt" login >"$QC/logs/live-refusals.log" 2>&1 || true
	grep -a '^REFUSAL' "$QC/logs/live-refusals.log" | cut -c1-300
	rm -f "$QC/disks/other.qcow2"
	;;
convert)
	bash "$HERE/run.sh" kill neo-host 2>/dev/null || true
	[ "${1:-}" != hot ] || bash "$HERE/mkhot.sh"
	bash "$HERE/boot.sh" live --fresh-vars
	bash "$HERE/wait-for.sh" "$(vm_dir neo-host)/serial.log" 'system maintenance' 300
	[ "${1:-}" != hot ] || expect "$HERE/console.exp" 3222 60 "$HERE/scripts/hot-sync.txt" login
	expect "$HERE/console.exp" 3222 120 "$HERE/scripts/convert-happy.txt" login >"$QC/logs/convert.log" 2>&1 || true
	tail -n 40 "$QC/logs/convert.log"
	;;
locked)
	bash "$HERE/run.sh" kill neo-host 2>/dev/null || true
	bash "$HERE/boot.sh" neo-host --fresh-vars
	bash "$HERE/run.sh" wait-ssh neo-host 1500
	bash "$HERE/vmssh.sh" neo-host --script "$HERE/guest/checks-locked.sh" | tee "$QC/logs/checks-locked.log"
	record "$QC/logs/checks-locked.log"
	;;
unlock)
	bash "$HERE/lockpage.sh" status
	bash "$HERE/lockpage.sh" unlock 'dry run password one 2026'
	t=0
	until [ "$(bash "$HERE/lockpage.sh" status | grep -c 'ready\|unlocked')" -gt 0 ] || [ "$t" -ge 900 ]; do
		sleep 5
		t=$((t + 5))
	done
	bash "$HERE/lockpage.sh" status
	bash "$HERE/vmssh.sh" neo-host --script "$HERE/guest/checks-unlocked.sh" | tee "$QC/logs/checks-unlocked.log"
	record "$QC/logs/checks-unlocked.log"
	;;
check-old)
	bash "$HERE/vmssh.sh" neo-host --script "$HERE/guest/check-oldlayout.sh" | tee "$QC/logs/checks-old.log"
	record "$QC/logs/checks-old.log"
	;;
record) record "${1:?log}" ;;
*) die "usage: scenarios.sh setup|fresh|phase1|checkpoint|restore|refusals|convert|locked|unlock|check-old|record" ;;
esac
