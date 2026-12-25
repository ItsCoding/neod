#!/bin/bash
# G5: writes TOKEN into the RESERVE of the new disk (behind the last partition) so that the leak check of the cut-over has something to find. The reserve was
# discarded by prepare: this puts one line of data into it. Run in the guest as root.   plant-reserve.sh ITEM TOKEN|@FILE [DISK]
# With @FILE the token is read from the file and never printed: the leak check looks for the move's OWN canary (/var/lib/neo-move/canary), not for any token.
token="${2:?token}"
case "$token" in @*) token="$(cat "${token#@}" 2>/dev/null)" ;; esac
[ -n "$token" ] || { fail reserve "no token in ${2#@}"; exit 0; }
disk="${3:-/dev/nvme0n1}"
end_s="$(sfdisk -d "$disk" | awk -F'[=,: ]+' '/^\/dev/ { for (i = 1; i <= NF; i++) if ($i == "start") s = $(i + 1); for (i = 1; i <= NF; i++) if ($i == "size") z = $(i + 1); e = s + z } END { print e }')"
total_s="$(blockdev --getsz "$disk")"
[ "${total_s:-0}" -gt "${end_s:-0}" ] || { fail reserve "no reserve behind the last partition (disk ${total_s:-?} sectors, last partition ends at ${end_s:-?}): $(sfdisk -d "$disk" 2>&1 | tail -n 6 | tr '\n' '|' | cut -c1-500)"; exit 0; }
off=$(( (end_s + (total_s - end_s) / 2) * 512 ))
# buffered and flushed: with oflag=direct a write of one byte is refused ("Invalid argument"), and nothing was planted. What was written is read back.
printf 'x %s-reserve y' "$token" | dd of="$disk" bs=1 seek="$off" conv=notrunc,fsync status=none ||
	{ fail reserve "the token could not be written at byte $off of $disk"; exit 0; }
sync
back="$(dd if="$disk" bs=1 skip="$off" count=$((${#token} + 12)) status=none | tr -d '\0')"
case "$back" in *"$token"*) ;; *) fail reserve "the token is not at byte $off of $disk after the write"; exit 0 ;; esac
# and from the disk itself, past the page cache the write and the read above went through
direct="$(dd if="$disk" bs=4096 skip="$((off / 4096))" count=2 iflag=direct status=none | grep -a -c -F -- "$token")"
[ "${direct:-0}" -ge 1 ] || { fail reserve "the token is in the page cache but not on $disk itself (direct read at byte $off)"; exit 0; }
pass reserve "token planted at byte $off of $disk, read back from the disk itself, cksum $(printf '%s' "$token" | cksum | cut -d' ' -f1) ($(((total_s - end_s) / 2048)) MiB reserve behind the last partition)"
