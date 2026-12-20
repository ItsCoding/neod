#!/bin/bash
# E3b fix round 1, I1 (6): the restic side of "rotate the backup repository's password after the conversion" (docs/encrypted-state.md), run exactly as the document says on a
# THROWAWAY repository under /var/tmp (never neo's own repository): the pinned image of neo.env, a repository made with the OLD password, `key add`, `key remove` of the old key
# with the NEW password, then the old password opens nothing, the new one does, `check` passes, a snapshot made before the rotation restores. Prints CHECK lines (item 151).
set -u
IMG="$(sed -n 's/^NEO_RESTIC_IMAGE=//p' /etc/neo/neo.env)"
[ -n "$IMG" ] || { fail 151 "NEO_RESTIC_IMAGE is not in /etc/neo/neo.env"; exit 0; }
W=/var/tmp/restic-rotate
rm -rf "$W"
install -d -m 0700 "$W" "$W/cache" "$W/data" "$W/restore"
REPO="$W/repo"
install -d -m 0700 "$REPO"
printf 'hello from the rotation test\n' >"$W/data/file.txt"
# the document's text from here on (OLD would come from the printed kit)
OLD="$(openssl rand -base64 36 | tr -d '/+=\n' | cut -c1-40)"
NEW="$(openssl rand -base64 36 | tr -d '/+=\n' | cut -c1-40)"
(umask 077 && printf '%s' "$OLD" >/run/restic-old && printf '%s' "$NEW" >/run/restic-new)
restic() { docker run --rm --network none -v "$REPO":/repo -v /run/restic-old:/old:ro -v /run/restic-new:/new:ro -v "$W/cache":/cache -v "$W/data":/data:ro -v "$W/restore":/restore "$IMG" --repo /repo --cache-dir /cache "$@"; }
restic --password-file /old init >"$W/init.log" 2>&1 && pass 151 "a throwaway repository was made with the old password" || fail 151 "init failed: $(tail -n 3 "$W/init.log" | tr '\n' '|')"
restic --password-file /old backup /data >"$W/backup.log" 2>&1 && pass 151 "a snapshot was made before the rotation" || fail 151 "backup failed: $(tail -n 3 "$W/backup.log" | tr '\n' '|')"
restic --password-file /old key list >"$W/keys1.log" 2>&1
OLDID="$(sed -n 's/^\*\([0-9a-f]\{8\}\).*/\1/p' "$W/keys1.log" | head -n 1)"
[ -n "$OLDID" ] && pass 151 "key list marks the old key with a star: $OLDID" || fail 151 "no starred key in: $(tr '\n' '|' <"$W/keys1.log")"
restic --password-file /old key add --new-password-file /new >"$W/keyadd.log" 2>&1 && pass 151 "key add --new-password-file works (two keys open the repository)" || fail 151 "key add failed: $(tail -n 3 "$W/keyadd.log" | tr '\n' '|')"
restic --password-file /old key remove "$OLDID" >"$W/rm-self.log" 2>&1 && fail 151 "restic removed the key it was logged in with (the document says it refuses)" || pass 151 "key remove of the key in use is refused: $(tail -n 1 "$W/rm-self.log")"
restic --password-file /new key remove "$OLDID" >"$W/keyrm.log" 2>&1 && pass 151 "key remove OLDID with the new password works" || fail 151 "key remove failed: $(tail -n 3 "$W/keyrm.log" | tr '\n' '|')"
restic --password-file /old snapshots >"$W/old-open.log" 2>&1 && fail 151 "the OLD password still opens the repository" || pass 151 "the old password opens nothing now"
restic --password-file /new snapshots >"$W/new-open.log" 2>&1 && pass 151 "the new password opens the repository" || fail 151 "the new password does not open it: $(tail -n 3 "$W/new-open.log" | tr '\n' '|')"
restic --password-file /new check >"$W/check.log" 2>&1 && pass 151 "restic check passes after the rotation" || fail 151 "check failed: $(tail -n 3 "$W/check.log" | tr '\n' '|')"
restic --password-file /new restore latest --target /restore >"$W/restore.log" 2>&1
[ "$(cat "$W/restore/data/file.txt" 2>/dev/null)" = "hello from the rotation test" ] && pass 151 "the snapshot made before the rotation restores with the new password" || fail 151 "restore gave: $(find "$W/restore" -type f | head -3 | tr '\n' '|')"
case "$NEW" in *[!A-Za-z0-9_-]*) fail 151 "the generated password has characters that neo's own check refuses" ;; *) [ "${#NEW}" -ge 32 ] && pass 151 "the generated password has the form neo accepts ([A-Za-z0-9_-]{32,128}): ${#NEW} characters" || fail 151 "too short" ;; esac
rm -rf "$W" /run/restic-old /run/restic-new
