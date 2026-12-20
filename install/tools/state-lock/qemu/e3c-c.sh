#!/usr/bin/env bash
# E3c stage C: from checkpoint convertede3c (e3c-b.sh): a power cut, the locked boot and the unlock a second time, the late `rollback --from volume` on the live stick (a wired
# root, changes made in neo), the normal boot of the old layout and its checks (journal, orphan_file, no zero file, ...).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
H="$HERE"
export NEO_QEMU_NUC_BASE=provisioned-nuc-layout.qcow2 NEO_QEMU_SATA=1
rec() { bash "$H/scenarios.sh" record "$1" | tail -n 1; }
bash "$H/scenarios.sh" restore convertede3c
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/scenarios.sh" locked > "$QC/logs/locked2-e3c.log" 2>&1
grep -a "CHECK FAIL" "$QC/logs/locked2-e3c.log" | cut -c1-250
echo "LOCKED2-DONE"
bash "$H/scenarios.sh" unlock > "$QC/logs/unlocked2-e3c.log" 2>&1
grep -a "CHECK FAIL" "$QC/logs/unlocked2-e3c.log" | cut -c1-250
echo "UNLOCKED2-DONE"
bash "$H/vmssh.sh" neo-host --script "$H/guest/drop-units.sh" unlocked > "$QC/logs/drop-unlocked3-e3c.log" 2>&1; rec "$QC/logs/drop-unlocked3-e3c.log"
bash "$H/vmssh.sh" neo-host sync
bash "$H/run.sh" stop neo-host --wait 300
bash "$H/boot.sh" live --fresh-vars
bash "$H/wait-for.sh" "$QC/run/neo-host/serial.log" 'system maintenance' 400
expect "$H/console.exp" 3222 120 "$H/scripts/rollback-late-layout.txt" login > "$QC/logs/rollback-late-e3c.log" 2>&1 || true
grep -a "RC_A\|RC_B\|RC_C\|rollback seconds" "$QC/logs/rollback-late-e3c.log" | tail -n 6
echo "LATE-ROLLBACK-DONE"
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/boot.sh" neo-host --fresh-vars
bash "$H/run.sh" wait-ssh neo-host 1500
bash "$H/scenarios.sh" check-old | tee "$QC/logs/checkold-late-e3c.log" | grep -a "CHECK FAIL" | cut -c1-250
echo "E3C-C-DONE"
