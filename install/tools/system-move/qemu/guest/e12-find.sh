#!/bin/bash
# E12: the header backup `neo-unlock header-backup` made on the NAS share: its path, size, and that it is not a plain copy of the header (no LUKS magic).
set -u
path="$(find /mnt/neo -name 'neo-luks-header-*.bin.enc' 2>/dev/null | sort | tail -n 1)"
if [ -z "$path" ]; then fail E12 "no neo-luks-header-*.bin.enc below /mnt/neo after the header backup"; exit 0; fi
size="$(stat -c %s "$path")"
info E12 "the header backup: $path ($size bytes)"
[ "$size" -gt 1000000 ] && pass E12 "the backup has the size of a LUKS2 header ($size bytes)" || fail E12 "the backup is too small for a header ($size bytes)"
if head -c 6 "$path" | grep -q 'LUKS'; then fail E12 "the backup starts with the LUKS magic: it is not encrypted"; else pass E12 "the backup does not start with the LUKS magic (it is encrypted)"; fi
printf '%s\n' "$path" >/var/tmp/e12-backup-path
