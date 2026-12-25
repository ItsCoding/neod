#!/bin/bash
# G10: the recovery key of a move whose host was rebooted between `prepare`/`copy` and `cutover` (the key made at prepare lives in /run/neo-move, which a reboot
# empties): the key that ended up in /etc/neo/preboot/recovery/recovery-key must open the disk. The key is only read in this process and fed to cryptsetup on stdin.
set -u
f=/etc/neo/preboot/recovery/recovery-key
[ -s "$f" ] || { fail G10 "no recovery key file $f on the new system"; exit 0; }
dev="$(cryptsetup status neo-root 2>/dev/null | sed -n 's/^ *device: *//p')"
[ -b "$dev" ] || { fail G10 "no device for the open volume neo-root"; exit 0; }
key="$(tr -d '\n\r ' <"$f")"
case "$key" in
*-*) shape="with dashes" ;;
*) shape="without dashes" ;;
esac
plain="$(printf '%s' "$key" | tr -d '-' | tr a-z A-Z)"
if [ "${#plain}" = 56 ]; then pass G10 "the recovery key file holds 56 characters ($shape)"; else fail G10 "the recovery key has ${#plain} characters, not 56"; fi
if printf '%s' "$plain" | cryptsetup open --test-passphrase --key-file=- "$dev" >/dev/null 2>&1; then
	pass G10 "the recovery key (dashes removed, upper case) opens the disk: cryptsetup open --test-passphrase exit 0"
else
	fail G10 "the recovery key in $f does not open the disk"
fi
unset key plain
