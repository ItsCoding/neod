#!/usr/bin/env bash
# Boots the live ISO (directly, scripted root shell on the serial console) and runs one console script of scripts/ on it; prints the transcript's REFUSAL/CHECK lines.
#   stickrun.sh ISO SCRIPT [LOGNAME]       ISO: a path or "latest"; SCRIPT: a name under scripts/ (without .txt). The NAS must be up (boot.sh nas); the VM is left running afterwards.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
iso="${1:?iso}"
script="${2:?script}"
logname="${3:-$script}"
bash "$HERE/run.sh" kill neo-host 2>/dev/null || true
if [ "$iso" = latest ]; then bash "$HERE/boot.sh" live --fresh-vars; else bash "$HERE/boot.sh" live "$iso" --fresh-vars; fi
bash "$HERE/wait-for.sh" "$(vm_dir neo-host)/serial.log" 'system maintenance' 300
expect "$HERE/console.exp" 3222 120 "$HERE/scripts/$script.txt" login >"$QC/logs/$logname.log" 2>&1 || true
grep -a -E '^(REFUSAL|CHECK|STICK|=== )' "$QC/logs/$logname.log" | cut -c1-700
