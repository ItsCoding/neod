#!/usr/bin/env bash
# E3c stage B: the full conversion on the NUC layout from the final head, WITH slack behind the new partition (the root is grown to the last usable sector and a canary is
# planted in its last MiB, scripts/convert-slack.txt), the locked boot (Drop's units held back), argon2 512 MiB, the unlock (Drop's units start), the unlocked checks, the
# installer second run (verify.sh incl. the Drop checks), the slack read, the whole-disk raw scan. Starts from checkpoint p1e3c (e3c-a.sh).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
H="$HERE"
export NEO_QEMU_NUC_BASE=provisioned-nuc-layout.qcow2 NEO_QEMU_SATA=1
rec() { bash "$H/scenarios.sh" record "$1" | tail -n 1; }
sshs() { bash "$H/vmssh.sh" neo-host --script "$H/guest/$1" "${@:2}"; }
rm -f "$QC/iso/hot.iso"
bash "$H/scenarios.sh" restore p1e3c
bash "$H/run.sh" kill neo-host 2>/dev/null || true
# the control for the raw scan: a known plaintext (NEOCANARY) in every state path, half of it deleted again, planted after phase 1 (the conversion's final sync carries it)
bash "$H/boot.sh" neo-host --fresh-vars
bash "$H/run.sh" wait-ssh neo-host 1500
bash "$H/vmssh.sh" neo-host --script "$H/guest/plant-canary.sh" | grep -a CHECK
bash "$H/run.sh" stop neo-host --wait 300
bash "$H/boot.sh" live --fresh-vars
bash "$H/wait-for.sh" "$QC/run/neo-host/serial.log" 'system maintenance' 400
expect "$H/console.exp" 3222 120 "$H/scripts/convert-slack.txt" login > "$QC/logs/convert-e3c.log" 2>&1 || true
grep -a "LAST_USABLE\|SLACK_SECTOR\|not in use\|CANARY_BEFORE\|E2FSCK\|CONVERT_RC\|convert seconds\|zeroing\|still free\|zero fill" "$QC/logs/convert-e3c.log" | tail -n 14
echo "CONVERT-DONE"
bash "$H/scenarios.sh" locked > "$QC/logs/locked-e3c.log" 2>&1
grep -a "CHECK FAIL" "$QC/logs/locked-e3c.log" | cut -c1-250
echo "LOCKED-DONE"
sshs drop-units.sh locked > "$QC/logs/drop-locked-e3c.log" 2>&1; rec "$QC/logs/drop-locked-e3c.log"
grep -a "CHECK FAIL" "$QC/logs/drop-locked-e3c.log" | cut -c1-250
sshs slack-read.sh > "$QC/logs/slack-read-e3c.log" 2>&1; rec "$QC/logs/slack-read-e3c.log"
cat "$QC/logs/slack-read-e3c.log" | cut -c1-250
sshs argon2-opener.sh > "$QC/logs/argon2-e3c.log" 2>&1; rec "$QC/logs/argon2-e3c.log"
bash "$H/scenarios.sh" unlock > "$QC/logs/unlocked-e3c.log" 2>&1
grep -a "CHECK FAIL" "$QC/logs/unlocked-e3c.log" | cut -c1-250
echo "UNLOCKED-DONE"
sshs drop-units.sh unlocked > "$QC/logs/drop-unlocked-e3c.log" 2>&1; rec "$QC/logs/drop-unlocked-e3c.log"
grep -a "CHECK" "$QC/logs/drop-unlocked-e3c.log" | cut -c1-250
sshs s6-extras.sh > "$QC/logs/s6-extras-e3c.log" 2>&1; rec "$QC/logs/s6-extras-e3c.log"
sshs rpcbind-unlocked.sh > "$QC/logs/rpcbind-e3c.log" 2>&1; rec "$QC/logs/rpcbind-e3c.log"
sshs header-fresh.sh > "$QC/logs/header-fresh-e3c.log" 2>&1; rec "$QC/logs/header-fresh-e3c.log"
sshs header-nocopy.sh > "$QC/logs/header-nocopy-e3c.log" 2>&1; rec "$QC/logs/header-nocopy-e3c.log"
bash "$H/vmssh.sh" neo-host sudo rm -f /var/tmp/install-neo.log
sshs install-neo.sh
bash "$H/vmwait.sh" neo-host /var/tmp/install-neo.log 'verify: [0-9]+ passed' 3000
bash "$H/vmssh.sh" neo-host sudo grep -a "verify:" /var/tmp/install-neo.log | tee "$QC/logs/install2-e3c.log"
bash "$H/vmssh.sh" neo-host 'sudo grep -a "FAIL\|failed" /var/tmp/install-neo.log | head -n 8' | cut -c1-250
sshs wiring-after-install.sh > "$QC/logs/wiring2-e3c.log" 2>&1; rec "$QC/logs/wiring2-e3c.log"
grep -a "CHECK FAIL" "$QC/logs/wiring2-e3c.log" | cut -c1-250
sshs drop-units.sh unlocked > "$QC/logs/drop-unlocked2-e3c.log" 2>&1; rec "$QC/logs/drop-unlocked2-e3c.log"
cat "$H/guest/checklib.sh" "$H/guest/name-scan.sh" > "$QC/name-scan-full.sh"
bash "$H/vmssh.sh" neo-host --put "$QC/name-scan-full.sh" /home/user/name-scan-full.sh
bash "$H/vmssh.sh" neo-host 'sudo rm -f /home/user/name-scan-e3c.log; sudo nohup bash /home/user/name-scan-full.sh > /home/user/name-scan-e3c.log 2>&1 < /dev/null & echo started'
bash "$H/vmwait.sh" neo-host /home/user/name-scan-e3c.log 'CHECK (PASS|FAIL) 102' 9000
bash "$H/vmssh.sh" neo-host 'cat /home/user/name-scan-e3c.log' > "$QC/logs/name-scan-e3c.log"
cut -c1-700 "$QC/logs/name-scan-e3c.log"
rec "$QC/logs/name-scan-e3c.log"
bash "$H/vmssh.sh" neo-host sync
bash "$H/scenarios.sh" checkpoint convertede3c
echo "E3C-B-DONE"
