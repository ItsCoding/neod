#!/usr/bin/env bash
# E3c stage F: the installer's second run with the release built from the FINAL head (the stages A to E ran with the release of build 1; install/verify.sh was the only script of the
# release that changed after it, build 2 and build 3). Starts from checkpoint convertede3c (the converted NUC layout, state volume closed after the crash-consistent copy), a locked
# boot, the unlock through the page, the final release put in /home/user/neo, install.sh with verify.sh, the Drop units and the wiring after the installer.
# Needs build-all.sh e3cfinal first (release in dist-release; the newest tarball is used).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
H="$HERE"
export NEO_QEMU_NUC_BASE=provisioned-nuc-layout.qcow2 NEO_QEMU_SATA=1
rec() { bash "$H/scenarios.sh" record "$1" | tail -n 1; }
sshs() { bash "$H/vmssh.sh" neo-host --script "$H/guest/$1" "${@:2}"; }
TAR="$(ls -t "$REPO_DIR"/dist-release/neo-*-linux-amd64.tar.gz | head -n 1)"
[ -f "$TAR" ] || die "no release tarball in dist-release: run build-all.sh first"
NAME="$(basename "$TAR")"
echo "release $NAME"
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/scenarios.sh" restore convertede3c
bash "$H/boot.sh" neo-host --fresh-vars
bash "$H/run.sh" wait-ssh neo-host 1500
# ssh answers before the lock page does (the first try got HTTP 000): wait until the page says locked
t=0
until [ "$(bash "$H/lockpage.sh" status 2>/dev/null | grep -c locked)" -gt 0 ] || [ "$t" -ge 600 ]; do
	sleep 5
	t=$((t + 5))
done
bash "$H/scenarios.sh" unlock > "$QC/logs/unlocked-f-e3c.log" 2>&1
grep -a "CHECK FAIL" "$QC/logs/unlocked-f-e3c.log" | cut -c1-250
echo "UNLOCKED-DONE"
bash "$H/vmssh.sh" neo-host --put "$TAR" /home/user/
bash "$H/vmssh.sh" neo-host --script "$H/guest/swap-release.sh" "$NAME" | tee "$QC/logs/version-f-e3c.log"
bash "$H/vmssh.sh" neo-host sudo rm -f /var/tmp/install-neo.log
sshs install-neo.sh
bash "$H/vmwait.sh" neo-host /var/tmp/install-neo.log 'verify: [0-9]+ passed' 3000
bash "$H/vmssh.sh" neo-host sudo grep -a "verify:" /var/tmp/install-neo.log | tee "$QC/logs/install-f-e3c.log"
bash "$H/vmssh.sh" neo-host 'sudo grep -a "FAIL\|failed" /var/tmp/install-neo.log | head -n 8' | cut -c1-250
sshs wiring-after-install.sh > "$QC/logs/wiring-f-e3c.log" 2>&1; rec "$QC/logs/wiring-f-e3c.log"
grep -a "CHECK FAIL" "$QC/logs/wiring-f-e3c.log" | cut -c1-250
sshs drop-units.sh unlocked > "$QC/logs/drop-unlocked-f-e3c.log" 2>&1; rec "$QC/logs/drop-unlocked-f-e3c.log"
grep -a "CHECK FAIL" "$QC/logs/drop-unlocked-f-e3c.log" | cut -c1-250
echo "E3C-F-DONE"
