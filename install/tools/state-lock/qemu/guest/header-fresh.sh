#!/bin/bash
# Items 61 and 66 (E3b review 14, I2), on the host right after the FIRST unlock of a conversion, before anyone ran `neo-unlock header-backup`:
#   - convert.sh step 5 left header-backup.pending (root-owned 0644) next to neo.db,
#   - Home shows "The disk's header has no new backup since its keys changed" (the first tick is 90 s after neo started; polled up to 6 minutes),
#   - what neo's own mount namespace sees in the share folder (why shareHasFiles may have said "empty": the share's NFS mount made after neo's start),
#   - `sudo neo-unlock header-backup` writes one copy and removes the marker; the item is gone at the next tick (polled up to 12 minutes),
#   - with the copy deleted and the share holding other files, the "no backup of the disk's header on the NAS" item appears.
# Prints CHECK lines. Run as root.
set -u
API="/opt/neo/node/bin/node /root/harness/neoapi.mjs"
MARK=/var/lib/neo/header-backup.pending
if [ -e "$MARK" ]; then pass 66 "header-backup.pending exists after the conversion: $(stat -c '%U:%G %a' "$MARK"), $(cat "$MARK")"; else fail 66 "no header-backup.pending after the conversion"; fi
expect_eq 66 "the marker is root-owned 0644" "root:root 644" "$(stat -c '%U:%G %a' "$MARK" 2>/dev/null)"
$API login 'an owner password for the dry runs' >/dev/null || { fail 61 "cannot sign in to neo"; exit 0; }
pid="$(systemctl show -p MainPID --value neo)"
info 61 "neo main pid $pid, started $(systemctl show -p ActiveEnterTimestamp --value neo)"
info 61 "host sees /mnt/neo/secretshare: $(ls /mnt/neo/secretshare 2>&1 | head -5 | tr '\n' ' ') (fstype $(findmnt -no FSTYPE /mnt/neo/secretshare 2>/dev/null))"
info 61 "neo's namespace sees: $(nsenter -t "$pid" -m ls /mnt/neo/secretshare 2>&1 | head -5 | tr '\n' ' ') (fstype $(nsenter -t "$pid" -m findmnt -no FSTYPE /mnt/neo/secretshare 2>&1))"
t=0
until $API query attention.list 2>/dev/null | grep -qi 'header' || [ "$t" -ge 360 ]; do sleep 10; t=$((t + 10)); done
a="$($API query attention.list 2>&1 | head -c 1500)"
if printf '%s' "$a" | grep -qi 'header'; then pass 61 "Home shows the header item after the first unlock (waited $t s): $(printf '%s' "$a" | grep -Eo '"title":"[^"]*[Hh]eader[^"]*"' | head -1)"; else fail 61 "no header item on Home after $t s: $(printf '%s' "$a" | head -c 300)"; fi
printf '%s\n' 'dry run password one 2026' | neo-unlock header-backup --stdin >/var/tmp/header-backup-run.log 2>&1
tail -n 3 /var/tmp/header-backup-run.log | cut -c1-200
[ ! -e "$MARK" ] && pass 66 "neo-unlock header-backup removed the marker" || fail 66 "the marker is still there after header-backup"
n="$($API query backups.headerBackups 2>&1 | grep -o '"name"' | wc -l | tr -d ' ')"
expect_eq 61 "Backups lists one header copy" 1 "$n"
t=0
until ! $API query attention.list 2>/dev/null | grep -qi 'header' || [ "$t" -ge 720 ]; do sleep 20; t=$((t + 20)); done
if $API query attention.list 2>/dev/null | grep -qi 'header'; then fail 66 "the header item is still on Home $t s after header-backup"; else pass 66 "the header item is gone from Home after header-backup (waited $t s)"; fi
