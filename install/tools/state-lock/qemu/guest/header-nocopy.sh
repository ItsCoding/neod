#!/bin/bash
# Item 61 (E3b review 14, I2), second half: the share holds other files, no header copy and no marker: Home shows "No backup of the disk's header on the NAS" at the next tick
# (polled up to 12 minutes); after `neo-unlock header-backup` it is gone again. Prints CHECK lines. Run as root on the unlocked host.
set -u
API="/opt/neo/node/bin/node /root/harness/neoapi.mjs"
$API login 'an owner password for the dry runs' >/dev/null || { fail 61 "cannot sign in to neo"; exit 0; }
rm -f /mnt/neo/secretshare/neo-luks-header/*.bin.enc
[ ! -e /var/lib/neo/header-backup.pending ] || fail 61 "the marker exists in the no-copy test"
expect_eq 61 "the share lists the other files (not empty)" yes "$([ -n "$(ls /mnt/neo/secretshare)" ] && echo yes || echo no)"
t=0
until $API query attention.list 2>/dev/null | grep -q 'No backup of the disk.s header on the NAS' || [ "$t" -ge 720 ]; do sleep 20; t=$((t + 20)); done
if $API query attention.list 2>/dev/null | grep -q 'No backup of the disk.s header on the NAS'; then pass 61 "with no copy on a share that holds other files Home shows the no-copy item (waited $t s)"; else fail 61 "no no-copy item after $t s"; fi
printf '%s\n' 'dry run password one 2026' | neo-unlock header-backup --stdin >/var/tmp/header-backup-run2.log 2>&1
tail -n 2 /var/tmp/header-backup-run2.log | cut -c1-200
t=0
until ! $API query attention.list 2>/dev/null | grep -qi 'header' || [ "$t" -ge 720 ]; do sleep 20; t=$((t + 20)); done
if $API query attention.list 2>/dev/null | grep -qi 'header'; then fail 61 "the no-copy item is still there $t s after the copy was made"; else pass 61 "the no-copy item is gone after header-backup (waited $t s)"; fi
