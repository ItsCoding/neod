#!/bin/bash
# Items 53, 64: the lost-password drill on an unlocked host: passwd --recovery-key (the recovery key takes the old password's place), then luksDump shows keyslots 0 and 1
# only, the old password no longer opens, the new one does, a new header copy is on the share. Prints CHECK lines.
set -u
P0='dry run password one 2026'
P1='second dry run password 2026'
KEY="$(cat /srv/neo-state/recovery/recovery-key)"
part="$(blkid -t PARTLABEL=neo-state -o device | head -1)"
HDR=/mnt/neo/secretshare/neo-luks-header
before="$(ls "$HDR" | tr '\n' ' ')"
out="$(printf '%s\n%s\n' "$KEY" "$P1" | neo-unlock passwd --recovery-key --stdin 2>&1)"
rc=$?
printf '%s\n' "$out" | tail -4
if [ "$rc" -eq 0 ]; then pass 53 "passwd --recovery-key worked with the recovery key from the volume's file"; else fail 53 "passwd --recovery-key rc=$rc: $(printf '%s' "$out" | tail -2 | tr '\n' '|')"; fi
slots="$(cryptsetup luksDump "$part" | awk '/^Keyslots:/ { k = 1; next } /^Tokens:/ { k = 0 } k && /^  [0-9]+: luks2/ { printf "%s ", $1 }')"
expect_eq 64 "keyslots after passwd --recovery-key are 0 and 1 only" "0: 1: " "$slots"
printf '%s' "$P1" | cryptsetup open --test-passphrase --key-file=- "$part" && pass 53 "the new password opens the volume" || fail 53 "the new password does not open"
printf '%s' "$P0" | cryptsetup open --test-passphrase --key-file=- "$part" 2>/dev/null && fail 53 "the old password still opens the volume" || pass 53 "the old password no longer opens the volume"
printf '%s' "$KEY" | tr -d '-' | cryptsetup open --test-passphrase --key-file=- "$part" 2>/dev/null && pass 64 "the recovery key (the 56 characters of the file without its dashes) still opens keyslot 1" || fail 64 "the recovery key does not open the volume any more"
after="$(ls "$HDR" | tr '\n' ' ')"
info 53 "header copies before: $before / after: $after"
[ "$before" != "$after" ] && pass 53 "a new header copy is on the share" || fail 53 "the header copies are unchanged"
