#!/usr/bin/env bash
# Power cut at a chosen moment of a scripted console run: waits for a line of the serial log, then kills the NUC (QEMU quit: no shutdown, nothing flushed by the guest).
#   cutwatch.sh PATTERN [SECONDS=9000] [DELAY=0]     prints the seconds waited and the matching line; DELAY seconds after the match the NUC is killed (a cut in the middle of what the line announces)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
pat="${1:?pattern}"
max="${2:-9000}"
delay="${3:-0}"
log="$(vm_dir neo-host)/serial.log"
t=0
until grep -aq -- "$pat" "$log"; do
	[ "$t" -lt "$max" ] || die "no line matching '$pat' after $max s"
	sleep 2
	t=$((t + 2))
done
[ "$delay" -eq 0 ] || sleep "$delay"
bash "$HERE/run.sh" kill neo-host
echo "cut after $t s at: $(grep -a -- "$pat" "$log" | tail -n 1 | cut -c1-200)"
