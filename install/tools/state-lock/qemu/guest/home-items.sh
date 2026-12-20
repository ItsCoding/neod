#!/bin/bash
# Items 61, 66, 44 (as far as the API shows): the Home (attention) items of the state lock on the converted, unlocked host: statelock.status, the attention list with and without the header-backup marker,
# and with no header copy on the share. Prints CHECK lines.
set -u
API="/opt/neo/node/bin/node /root/harness/neoapi.mjs"
$API login 'an owner password for the dry runs' >/dev/null || { fail 61 "cannot sign in to neo"; exit 1; }
info 61 "statelock.status: $($API query statelock.status | head -c 400)"
a0="$($API query attention.list | head -c 1500)"
info 61 "attention now: $(printf '%s' "$a0" | head -c 700)"
printf '%s' "$a0" | grep -qi 'header' && info 66 "a header item is in the list before the test" || info 66 "no header item before the test"
touch /var/lib/neo/header-backup.pending
sleep 70
a1="$($API query attention.list | head -c 1500)"
printf '%s' "$a1" | grep -qi 'header' && pass 66 "with header-backup.pending touched a header item is on Home: $(printf '%s' "$a1" | grep -Eo '"title":"[^"]*[Hh]eader[^"]*"' | head -1)" || fail 66 "no header item after touching the marker: $(printf '%s' "$a1" | head -c 300)"
printf '%s\n' 'dry run password one 2026' | neo-unlock header-backup --stdin 2>&1 | tail -2 | cut -c1-200
sleep 70
a2="$($API query attention.list | head -c 1500)"
printf '%s' "$a2" | grep -qi 'header' && fail 66 "the header item is still there after header-backup: $(printf '%s' "$a2" | head -c 300)" || pass 66 "the header item is gone after header-backup"
info 61 "header copies listed by backups: $($API query backups.headerBackups 2>&1 | head -c 300)"
