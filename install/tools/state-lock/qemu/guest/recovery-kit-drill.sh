#!/bin/bash
# Items 46, 54, 56, 61, 66, 67 (the half that needs no neo UI), 71, 73, 100: the recovery folder, the kit, a new neo code, the header marker and a header backup on the converted,
# unlocked host. The volume's password must be P0. Prints CHECK lines.
set -u
P0='dry run password one 2026'
R=/srv/neo-state/recovery
part="$(blkid -t PARTLABEL=neo-state -o device | head -1)"
HDR=/mnt/neo/secretshare/neo-luks-header
# 56 modes
expect_eq 56 "the recovery folder is 0700 root" "700 root" "$(stat -c '%a %U' $R)"
bad="$(for f in "$R"/*; do [ "$(stat -c '%a %U' "$f")" = "600 root" ] || echo "$f"; done)"
expect_empty 56 "every file in the recovery folder is 0600 root" "$bad"
if sudo -u neo cat "$R/recovery-key" >/dev/null 2>&1; then fail 56 "the neo user can read the recovery key"; else pass 56 "the neo user cannot read the recovery key"; fi
# 67 the check of verify.sh, called as verify.sh calls it
. /home/user/neo/install/lib.sh
good="$(state_lock_recovery_modes 2>&1)"
expect_empty 67 "state_lock_recovery_modes is silent with the right modes" "$good"
chmod 755 $R
badout="$(state_lock_recovery_modes 2>&1)"
chmod 700 $R
[ -n "$badout" ] && pass 67 "state_lock_recovery_modes names the problem after chmod 755: $(printf '%s' "$badout" | head -c 160)" || fail 67 "no problem named after chmod 755"
expect_empty 67 "silent again after chmod 700" "$(state_lock_recovery_modes 2>&1)"
# 46 the key opens keyslot 1
KEY="$(cat $R/recovery-key)"
printf '%s' "$KEY" | tr -d '-' | cryptsetup open --test-passphrase --key-file=- "$part" 2>/dev/null && pass 46 "the recovery key opens the volume" || fail 46 "the recovery key does not open the volume"
printf '%s' "$KEY" | tr -d '-' | cryptsetup open --test-passphrase --key-slot 1 --key-file=- "$part" 2>/dev/null && pass 46 "the recovery key opens keyslot 1" || fail 46 "the recovery key does not open keyslot 1"
# the kit
kit="$(printf '%s\n' "$P0" | neo-unlock recovery-kit --stdin 2>&1)"
rc=$?
expect_eq 100 "recovery-kit exit code" 0 "$rc"
printf '%s' "$kit" | grep -q "$KEY" && pass 46 "the kit shows the recovery key of the file" || fail 46 "the kit does not show the recovery key"
printf '%s' "$kit" | grep -qi 'restic' && pass 100 "the kit shows the restic password section" || fail 100 "no restic section in the kit"
# 54 / 73 a new neo code
code1="$(printf '%s\n' "$P0" | neo-unlock recovery-kit --new-neo-code --stdin 2>&1 | grep -Eo '[A-Z0-9]{4,}(-[A-Z0-9]{4,}){2,}' | tail -1)"
info 54 "first new code: ${code1:+made}"
expect_eq 73 "secret.key.recovery is 600 neo:neo" "600 neo:neo" "$(stat -c '%a %U:%G' /var/lib/neo/secret.key.recovery 2>&1)"
expect_empty 73 "no .new file is left in /var/lib/neo" "$(ls /var/lib/neo | grep -E 'secret.key.*\.new' || true)"
[ -f $R/neo-recovery-code ] && pass 54 "neo-recovery-code exists in the recovery folder" || fail 54 "no neo-recovery-code"
expect_eq 54 "neo-recovery-code is 0600 root" "600 root" "$(stat -c '%a %U' $R/neo-recovery-code 2>&1)"
cat $R/neo-recovery-code >/tmp/code-a 2>/dev/null
printf '%s\n' "$P0" | neo-unlock recovery-kit --new-neo-code --stdin >/dev/null 2>&1
if cmp -s /tmp/code-a $R/neo-recovery-code; then fail 54 "a second --new-neo-code gave the same code"; else pass 54 "a second --new-neo-code gave a different code (the earlier one is replaced)"; fi
rm -f /tmp/code-a
expect_empty 73 "no .new file left after the second run" "$(ls /var/lib/neo | grep -E 'secret.key.*\.new' || true)"
# 61 / 66 / 71 the header copy and its marker
n0="$(ls "$HDR" 2>/dev/null | wc -l | tr -d ' ')"
info 61 "header copies on the share now: $n0 ($(ls "$HDR" 2>/dev/null | tr '\n' ' '))"
[ "$n0" -ge 1 ] && pass 61 "at least one header copy is on the share" || fail 61 "no header copy on the share"
pend=/var/lib/neo/header-backup.pending
[ ! -e $pend ] && pass 66 "no header-backup.pending after the conversion's header backups" || info 66 "header-backup.pending exists before the test"
touch $pend
out="$(printf '%s\n' "$P0" | neo-unlock header-backup --stdin 2>&1)"
rc=$?
printf '%s\n' "$out" | tail -2 | cut -c1-200
expect_eq 71 "header-backup exit code (the automount of the share was triggered)" 0 "$rc"
[ ! -e $pend ] && pass 66 "header-backup took the marker away" || fail 66 "header-backup.pending is still there"
n1="$(ls "$HDR" | wc -l | tr -d ' ')"
info 66 "header copies after: $n1 ($(ls "$HDR" | tr '\n' ' '))"
expect_match 71 "the share is NFS" 'nfs' "$(findmnt -no FSTYPE /mnt/neo/secretshare)"
