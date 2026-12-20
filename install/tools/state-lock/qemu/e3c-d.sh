#!/usr/bin/env bash
# E3c stage D (review 15, N1): a power cut INSIDE the scrub (journal off, zero file growing), then rollback --no-state-part on the stick, then a normal boot: the root has its journal
# AND its orphan_file feature again (check-old, item 155). Starts from checkpoint p1e3c.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
H="$HERE"
export NEO_QEMU_NUC_BASE=provisioned-nuc-layout.qcow2 NEO_QEMU_SATA=1
rm -f "$QC/iso/hot.iso"
bash "$H/scenarios.sh" restore p1e3c
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/boot.sh" live --fresh-vars
bash "$H/wait-for.sh" "$QC/run/neo-host/serial.log" 'system maintenance' 400
( bash "$H/cutwatch.sh" 'scrubbing the shrunk root' 14000 150 > "$QC/logs/cutscrub-watch-e3c.log" 2>&1 ) &
WATCH=$!
expect "$H/console.exp" 3222 120 "$H/scripts/convert-layout-tee.txt" login > "$QC/logs/convert-cutscrub-e3c.log" 2>&1 || true
wait "$WATCH" || true
cat "$QC/logs/cutscrub-watch-e3c.log"
bash "$H/boot.sh" live --fresh-vars
bash "$H/wait-for.sh" "$QC/run/neo-host/serial.log" 'system maintenance' 400
expect "$H/console.exp" 3222 120 "$H/scripts/scrubcut-inspect-rollback.txt" login > "$QC/logs/rollback-cutscrub-e3c.log" 2>&1 || true
grep -a "features\|state:\|RB_RC\|orphan\|rolled back\|zero" "$QC/logs/rollback-cutscrub-e3c.log" | grep -av "^root@" | cut -c1-250
echo "ROLLBACK-DONE"
bash "$H/run.sh" kill neo-host 2>/dev/null || true
bash "$H/boot.sh" neo-host --fresh-vars
bash "$H/run.sh" wait-ssh neo-host 1500
bash "$H/scenarios.sh" check-old | tee "$QC/logs/checkold-cutscrub-e3c.log" | grep -a "CHECK" | cut -c1-250
echo "E3C-D-DONE"
