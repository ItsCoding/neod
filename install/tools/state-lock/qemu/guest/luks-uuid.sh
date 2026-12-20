#!/bin/bash
# Item 147: the LUKS UUID of the neo-state partition of the NUC disk (run on the converted host, as root). A second conversion over an old header must make a
# NEW volume: the line "LUKS_UUID=<uuid>" is what the run compares with the OLD_LUKS_UUID that scripts/after-cut5.txt printed on the stick.
dev="$(lsblk -nrpo PATH,PARTLABEL | awk '$2 == "neo-state" { print $1; exit }')"
if [ -z "$dev" ]; then
	fail 147 "no partition with the label neo-state"
	exit 0
fi
uuid="$(cryptsetup luksUUID "$dev" 2>/dev/null)"
[ -n "$uuid" ] || uuid="$(cryptsetup luksDump "$dev" | awk '/^UUID:/ { print $2; exit }')"
if [ -n "$uuid" ]; then
	info 147 "LUKS_UUID=$uuid ($dev)"
	echo "LUKS_UUID=$uuid"
else
	fail 147 "no LUKS UUID could be read from $dev"
fi
