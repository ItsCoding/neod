#!/bin/bash
# E12: damages the LUKS header of the open system volume (zeros over its first 16 MiB: both binary headers, the JSON areas and the keyslots). The mapping
# that is open keeps working until the reboot. Run in the guest as root.
set -u
dev="$(cryptsetup status neo-root 2>/dev/null | sed -n 's/^ *device: *//p')"
[ -b "$dev" ] || { fail E12 "no device found for the open volume neo-root: $(cryptsetup status neo-root 2>&1 | head -n 3 | tr '\n' ' ')"; exit 0; }
cryptsetup isLuks "$dev" && pass E12 "before: $dev is a LUKS volume" || fail E12 "before: $dev is not a LUKS volume"
dd if=/dev/zero of="$dev" bs=1M count=16 conv=notrunc,fsync 2>/dev/null
if cryptsetup isLuks "$dev"; then fail E12 "the header is still a LUKS header after the zeros"; else pass E12 "after the zeros $dev has no LUKS header (it cannot be opened)"; fi
