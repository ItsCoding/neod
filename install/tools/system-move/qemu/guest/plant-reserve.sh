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
printf 'x %s-reserve y' "$token" | dd of="$disk" bs=1 seek="$off" conv=notrunc oflag=direct status=none
sync
pass reserve "token planted at byte $off of $disk ($(((total_s - end_s) / 2048)) MiB reserve behind the last partition)"
