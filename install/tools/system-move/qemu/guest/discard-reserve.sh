#!/bin/bash
# G5: discards (TRIM) the reserve of the new disk again, as prepare did: what was planted by plant-reserve.sh is gone and the reserve reads zeros.   discard-reserve.sh ITEM [DISK]
disk="${2:-/dev/nvme0n1}"
end_s="$(sfdisk -d "$disk" | awk -F'[=,: ]+' '/^\/dev/ { for (i = 1; i <= NF; i++) if ($i == "start") s = $(i + 1); for (i = 1; i <= NF; i++) if ($i == "size") z = $(i + 1); e = s + z } END { print e }')"
total_s="$(blockdev --getsz "$disk")"
if err="$(blkdiscard -o $((end_s * 512)) -l $(((total_s - end_s) * 512)) "$disk" 2>&1)"; then
	pass reserve "the reserve of $disk is discarded again"
else
	fail reserve "blkdiscard of the reserve failed (from sector ${end_s:-?} of ${total_s:-?}): $err"
fi
