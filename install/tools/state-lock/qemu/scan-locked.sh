#!/usr/bin/env bash
# The raw whole-disk scan (guest/name-scan.sh) on a host that may be LOCKED: scan-locked.sh LOGNAME [TIMEOUT_SECONDS]. Nothing is uploaded to or written in /home/user (a locked host
# has no /home/user): the script goes through ssh's stdin to /run (tmpfs), the log is written in /run, and the log is copied to $QC/logs/LOGNAME.log when the scan has ended.
# E3c: the first run of this scan on the second conversion's disk waited 9000 s for a log in /home/user that could not be made.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
log="${1:?usage: scan-locked.sh LOGNAME [TIMEOUT_SECONDS]}"
limit="${2:-9000}"
cat "$HERE/guest/checklib.sh" "$HERE/guest/name-scan.sh" | vm_ssh neo-host 'sudo tee /run/name-scan-full.sh >/dev/null'
# root makes the log: /run is not writable for the login user (the redirect must happen inside sudo)
vm_ssh neo-host "sudo rm -f /run/$log.log; sudo bash -c 'nohup bash /run/name-scan-full.sh > /run/$log.log 2>&1 < /dev/null &'; echo started"
bash "$HERE/vmwait.sh" neo-host "/run/$log.log" 'CHECK (PASS|FAIL) 102' "$limit" || true
vm_ssh neo-host "sudo cat /run/$log.log" > "$QC/logs/$log.log"
cut -c1-700 "$QC/logs/$log.log"
