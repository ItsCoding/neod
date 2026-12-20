#!/bin/bash
# Item 55 (first half): on a LOCKED host, overwrite the LUKS header (the first 16 MiB) of the neo-state partition. Nothing of the data area is touched.
set -u
part="$(blkid -t PARTLABEL=neo-state -o device | head -1)"
[ -n "$part" ] || { fail 55 "no neo-state partition"; exit 1; }
if [ -e /dev/mapper/neo-state ]; then fail 55 "the volume is open: not damaging an open volume"; exit 1; fi
dd if=/dev/zero of="$part" bs=1M count=16 conv=notrunc status=none
sync
if cryptsetup isLuks "$part" 2>/dev/null; then fail 55 "the header is still a LUKS header"; else pass 55 "the header of $part is gone (cryptsetup isLuks fails)"; fi
