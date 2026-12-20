#!/bin/bash
# Items 45, 53, 64, 120, 125: neo-unlock passwd with the one password rule (12 to 512 UTF-16 units), then back to the dry-run password. Run unlocked.
# Prints CHECK lines. The old password is P0; every step that works changes the volume's password, the next step uses it as the old one.
set -u
P0='dry run password one 2026'
cur="$P0"
HDR=/mnt/neo/secretshare/neo-luks-header
nhdr() { ls "$HDR" 2>/dev/null | grep -c 'neo-luks-header-.*\.bin\.enc$' || true; }
try() { # name new-password expect(ok|refuse)
	local name="$1" new="$2" want="$3" out rc
	out="$(printf '%s\n%s\n' "$cur" "$new" | neo-unlock passwd --stdin 2>&1)"
	rc=$?
	if [ "$want" = ok ]; then
		if [ "$rc" -eq 0 ]; then
			pass 120 "passwd accepts $name"
			cur="$new"
		else
			fail 120 "passwd refused $name: $(printf '%s' "$out" | tail -2 | tr '\n' '|')"
		fi
	else
		if [ "$rc" -ne 0 ]; then pass 120 "passwd refuses $name ($(printf '%s' "$out" | tail -1 | head -c 120))"; else
			fail 120 "passwd accepted $name"
			cur="$new"
		fi
	fi
}
opens() { # password: does it open keyslot 0 or 1
	local part
	part="$(blkid -t PARTLABEL=neo-state -o device | head -1)"
	printf '%s' "$1" | cryptsetup open --test-passphrase --key-file=- "$part" 2>/dev/null
}
before="$(nhdr)"
info 45 "header copies before: $before"
try "11 characters" "elevenchars" refuse
try "513 characters" "$(printf 'a%.0s' $(seq 1 513))" refuse
try "257 emoji (514 UTF-16 units)" "$(printf '😀%.0s' $(seq 1 257))" refuse
try "12 characters" "twelve chars" ok
opens "twelve chars" && pass 120 "the 12-character password opens the volume" || fail 120 "the 12-character password does not open the volume"
opens "$P0" && fail 120 "the old password still opens the volume" || pass 120 "the old password no longer opens the volume"
try "512 characters" "$(printf 'b%.0s' $(seq 1 512))" ok
try "256 emoji (512 UTF-16 units)" "$(printf '😀%.0s' $(seq 1 256))" ok
opens "$(printf '😀%.0s' $(seq 1 256))" && pass 120 "the 256-emoji password opens the volume (non-ASCII bytes)" || fail 120 "the emoji password does not open"
try "a non-ASCII password" "pässwörd-日本語-2026" ok
try "back to the dry-run password" "$P0" ok
opens "$P0" && pass 120 "the dry-run password opens again" || fail 120 "the dry-run password does not open"
after="$(nhdr)"
info 45 "header copies after: $after"
[ "$after" -ge 1 ] && pass 45 "a header copy is on the share after passwd ($after)" || fail 45 "no header copy after passwd"
ls -la "$HDR" | tail -5
stat -c '%U:%G %a' "$HDR"/*.bin.enc | sort | uniq -c
