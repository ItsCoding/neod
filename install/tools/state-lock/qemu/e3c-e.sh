#!/usr/bin/env bash
# E3c stage E (item 147, review 15 N5): a power cut after luksFormat of step 5, the stopped partition read (OLD_LUKS_UUID), rollback --state-part, a normal boot, fresh backups, phase 1
# --refresh, the second conversion on the start the rollback wiped (item 147), the locked boot, the LUKS UUID of the new volume (it must differ), the whole-disk scan. Starts from checkpoint p1e3c.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
H="$HERE"
export NEO_QEMU_NUC_BASE=provisioned-nuc-layout.qcow2 NEO_QEMU_SATA=1
rm -f "$QC/iso/hot.iso"
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/scenarios.sh" restore p1e3c
bash "$H/boot.sh" neo-host --fresh-vars
bash "$H/run.sh" wait-ssh neo-host 1500
bash "$H/vmssh.sh" neo-host --script "$H/guest/plant-canary.sh" | grep -a CHECK
bash "$H/vmssh.sh" neo-host --script "$H/guest/refresh-backups.sh" > "$QC/logs/refresh-backups-cut5-e3c.log" 2>&1
bash "$H/run.sh" stop neo-host --wait 300
bash "$H/boot.sh" live --fresh-vars
bash "$H/wait-for.sh" "$QC/run/neo-host/serial.log" 'system maintenance' 400
( bash "$H/cutwatch.sh" 'copying the bind sources from the USB volume' 14000 > "$QC/logs/cut5-watch-e3c.log" 2>&1 ) &
WATCH=$!
expect "$H/console.exp" 3222 120 "$H/scripts/convert-cut5.txt" login > "$QC/logs/convert-cut5-e3c.log" 2>&1 || true
wait "$WATCH" || true
cat "$QC/logs/cut5-watch-e3c.log"
bash "$H/boot.sh" live --fresh-vars
bash "$H/wait-for.sh" "$QC/run/neo-host/serial.log" 'system maintenance' 400
expect "$H/console.exp" 3222 120 "$H/scripts/after-cut5.txt" login > "$QC/logs/after-cut5-e3c.log" 2>&1 || true
grep -a "ISLUKS_RC\|OLD_LUKS_UUID=\|TYPE=" "$QC/logs/after-cut5-e3c.log" | head -n 6
expect "$H/console.exp" 3222 120 "$H/scripts/rollback-statepart.txt" login > "$QC/logs/rollback-cut5-e3c.log" 2>&1 || true
grep -a "RB_RC\|rollback seconds\|rolled back" "$QC/logs/rollback-cut5-e3c.log" | grep -av "^root@" | cut -c1-200
echo "ROLLBACK-DONE"
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/boot.sh" neo-host --fresh-vars
bash "$H/run.sh" wait-ssh neo-host 1500
bash "$H/scenarios.sh" check-old | tee "$QC/logs/checkold-cut5-e3c.log" | grep -a "CHECK" | cut -c1-200
bash "$H/vmssh.sh" neo-host --script "$H/guest/refresh-backups.sh" > "$QC/logs/refresh-backups-cut5b-e3c.log" 2>&1
bash "$H/scenarios.sh" phase1 --refresh > "$QC/logs/phase1-refresh-cut5-e3c.log" 2>&1
tail -n 2 "$QC/logs/phase1-refresh-cut5-e3c.log" | cut -c1-200
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/boot.sh" live --fresh-vars
bash "$H/wait-for.sh" "$QC/run/neo-host/serial.log" 'system maintenance' 400
expect "$H/console.exp" 3222 120 "$H/scripts/convert-layout.txt" login > "$QC/logs/convert-cut5b-e3c.log" 2>&1 || true
grep -a "CONVERT_RC\|convert seconds" "$QC/logs/convert-cut5b-e3c.log" | tail -n 2
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/boot.sh" neo-host --fresh-vars
bash "$H/run.sh" wait-ssh neo-host 1500
bash "$H/vmssh.sh" neo-host --script "$H/guest/luks-uuid.sh" | tee "$QC/logs/luks-uuid-e3c.log"
# the host is locked after the second conversion: no /home/user, so the scan goes through /run (scan-locked.sh)
bash "$H/scan-locked.sh" name-scan-cut5-e3c 9000
echo "E3C-E-DONE"
