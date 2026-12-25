#!/bin/bash
# G5: what the move tool's OWN raw read finds in the reserve of the new disk, with the tool's own functions (its libraries, loaded from the guest's copy of
# the tool). The first run that had a token in the reserve let the cut-over through: this says whether the tool's read can see the token at all, from which
# disk and which MiB it reads, and what a second read of the same range finds. Run in the guest as root.   leak-probe.sh ITEM MOVE.SH [PARTITION]
item="${1:?item}"
move="${2:?move.sh}"
part="${3:-/dev/nvme0n1p3}"
MOVE_HOME="$(dirname "$move")"
INSTALL="$(cd "$MOVE_HOME/../.." && pwd)"
for f in "$INSTALL/preboot/lib.sh" "$MOVE_HOME/lib.sh" "$MOVE_HOME/prepare.sh" "$MOVE_HOME/boot-lib.sh"; do
	# shellcheck source=/dev/null
	. "$f" || { fail "$item" "cannot load $f"; exit 0; }
done
token="$(cat "$(move_run_dir)/canary" 2>/dev/null)"
[ -n "$token" ] || { fail "$item" "there is no canary in the run folder"; exit 0; }
disk="$(conv_parent_disk "$part")"
info "$item" "lsblk PKNAME of $part: $(lsblk -no PKNAME "$part" 2>&1 | tr '\n' '|') so the disk is $disk"
info "$item" "tools: $(grep --version | head -n 1); $(dd --version | head -n 1); $(lsblk --version)"
from="$(move_reserve_start "$disk" encrypted)"
# the tool's read in a subshell: a refusal of it ends the subshell, not this script, and its text is the answer
hits="$( (move_raw_hits "$disk" "$token" "$from") 2>&1)"
again="$(dd if="$disk" bs=1M iflag=skip_bytes skip="$((${from:-0} * 1048576))" status=none 2>/dev/null | LC_ALL=C grep -a -z -c -F -- "$token")"
# past the page cache, from the disk itself: what is only cached, and what has left the disk since, differ here
direct="$(dd if="$disk" bs=1M iflag=direct skip="${from:-0}" status=none 2>/dev/null | LC_ALL=C grep -a -z -c -F -- "$token")"
info "$item" "canary cksum $(printf '%s' "$token" | cksum | cut -d' ' -f1): the disk itself (direct read) holds ${direct:-nothing} record(s) from MiB $from"
case "$hits" in
'' | *[!0-9]* | 0) fail "$item" "the move tool's own raw read does not see the planted token: it says '$hits' for $disk from MiB $from (a second read of that range: ${again:-nothing})" ;;
*) pass "$item" "the move tool's own raw read sees the planted token: $hits record(s) on $disk from MiB $from (second read: $again)" ;;
esac
