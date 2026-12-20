#!/bin/bash
# Concern (c) of E3b review 14 / MUST-PROVE item 3: argon2id with 512 MiB through the REAL opener socket (neo-unlock-open.service, MemoryMax=1536M, the sandbox of the unit)
# and the REAL lock page, on a throwaway LUKS2 volume. QEMU's TCG benchmark lowers the memory of the real volume to 213 MiB, so the throwaway volume is made with
# `--pbkdf-force-iterations 4 --pbkdf-memory 524288` (no benchmark: the memory stays 512 MiB, whatever the speed). Run on the LOCKED converted host as root (vmssh.sh --script).
#
# The throwaway volume is a 96 MiB image on a loop device with a GPT partition (so that it has a PARTUUID, which is how state-lock.conf names the volume). The host's
# state-lock.conf is pointed at it for the test and put back afterwards (and the real volume is never touched: it stays locked). The volume holds an empty ext4, so
# after the open the unlock fails at the binds ("missing source"), which is what is expected: the point is that the OPEN happened under the sandbox with 512 MiB.
# Prints CHECK lines for item 3.
set -u
IMG=/run/neo-argon2.img
PW='argon2 sandbox test password 2026'
CONF=/etc/neo/state-lock.conf
LOOP=""
cleanup() {
	systemctl stop neo-unlocked.target >/dev/null 2>&1 || true
	systemctl stop neo-state-binds.service >/dev/null 2>&1 || true
	umount /srv/neo-state >/dev/null 2>&1 || true
	cryptsetup close neo-state >/dev/null 2>&1 || true
	[ -z "$LOOP" ] || losetup -d "$LOOP" >/dev/null 2>&1 || true
	if [ -f /run/state-lock.conf.orig ]; then cp -p /run/state-lock.conf.orig "$CONF" && rm -f /run/state-lock.conf.orig; fi
	rm -f "$IMG"
	systemctl reset-failed >/dev/null 2>&1 || true
	systemctl stop neo-unlock-open.service >/dev/null 2>&1 || true
}
trap cleanup EXIT

# the host must be locked and quiet, and the real volume closed
[ ! -e /dev/mapper/neo-state ] || { fail 3 "the host is not locked (/dev/mapper/neo-state exists): this test needs the locked host"; exit 0; }
cp -p "$CONF" /run/state-lock.conf.orig
truncate -s 96M "$IMG"
parted -s "$IMG" mklabel gpt mkpart throwaway 1MiB 100% >/dev/null 2>&1
LOOP="$(losetup -f --show -P "$IMG")"
udevadm settle
P="${LOOP}p1"
[ -b "$P" ] || { partprobe "$LOOP"; udevadm settle; }
PU="$(blkid -s PARTUUID -o value "$P" 2>/dev/null)"
[ -n "$PU" ] || { fail 3 "the throwaway partition has no PARTUUID ($P)"; exit 0; }
info 3 "throwaway volume: $P PARTUUID $PU"
printf '%s' "$PW" | cryptsetup luksFormat --type luks2 --pbkdf argon2id --pbkdf-memory 524288 --pbkdf-force-iterations 4 --pbkdf-parallel 1 --batch-mode --key-file=- "$P" >/dev/null
dump="$(cryptsetup luksDump "$P" 2>&1)"
expect_match 3 "the throwaway volume's keyslot is argon2id with 524288 KiB (512 MiB) and 4 iterations" 'Memory:[[:space:]]+524288' "$dump"
expect_match 3 "(its time cost is the forced 4)" 'Time cost:[[:space:]]+4' "$dump"
# an ext4 inside, so that the open is followed by a mount
printf '%s' "$PW" | cryptsetup open --key-file=- "$P" neo-argon2-mk >/dev/null && mkfs.ext4 -q /dev/mapper/neo-argon2-mk && cryptsetup close neo-argon2-mk
# point the host's config at it (same owner and mode: cp -p, then an edit in place)
sed -i "s/\"partUuid\"[[:space:]]*:[[:space:]]*\"[^\"]*\"/\"partUuid\": \"$PU\"/" "$CONF"
grep -q "$PU" "$CONF" || { fail 3 "state-lock.conf could not be pointed at the throwaway volume"; exit 0; }
free_before="$(free -m | awk '/^Mem:/ { print $7 }')"
info 3 "available memory before the open: $free_before MiB; MemoryMax of the opener: $(systemctl show neo-unlock-open.service -p MemoryMax --value)"
start=$(date +%s)
# the lock page, as a browser sends it (same origin); the page talks to the opener socket
resp="$(curl -sk --max-time 300 -w '\nHTTP %{http_code}' -X POST https://10.0.2.15/unlock -H 'content-type: application/json' -H 'Origin: https://10.0.2.15' --data "{\"secret\":\"$PW\"}" 2>&1)"
secs=$(( $(date +%s) - start ))
info 3 "the page answered after $secs s: $(printf '%s' "$resp" | head -c 300 | tr '\n' '|')"
peak="$(systemctl show neo-unlock-open.service -p MemoryPeak --value 2>/dev/null)"
cur_state="$(curl -sk --max-time 20 https://10.0.2.15/status 2>&1 | head -c 400)"
info 3 "the page's status afterwards: $cur_state"
# the open happened: the mapper exists (the opener ran cryptsetup under its sandbox, with the 512 MiB of the keyslot)
if [ -e /dev/mapper/neo-state ] && cryptsetup status neo-state >/dev/null 2>&1; then
	pass 3 "argon2id with 512 MiB opened the throwaway volume through the page and the opener socket (/dev/mapper/neo-state exists, ${secs} s)"
else
	fail 3 "the throwaway volume was not opened through the page (no /dev/mapper/neo-state); page said: $(printf '%s' "$resp" | head -c 300 | tr '\n' '|')"
fi
case "$peak" in
'' | '[not set]' | 18446744073709551615) info 3 "MemoryPeak of the opener: not reported" ;;
*)
	info 3 "MemoryPeak of the opener: $((peak / 1024 / 1024)) MiB (MemoryMax 1536 MiB)"
	if [ "$peak" -ge $((480 * 1024 * 1024)) ] && [ "$peak" -lt $((1536 * 1024 * 1024)) ]; then pass 3 "the opener's memory peak was $((peak / 1024 / 1024)) MiB: the 512 MiB of argon2id fit under MemoryMax=1536M"; else fail 3 "the opener's memory peak was $((peak / 1024 / 1024)) MiB (expected 480 to 1535)"; fi
	;;
esac
oom="$(journalctl -b --no-pager -u neo-unlock-open.service 2>/dev/null | grep -iE 'oom|memory cgroup|out of memory|killed' | head -3; dmesg 2>/dev/null | grep -iE 'oom-kill|Out of memory' | head -3)"
expect_empty 3 "no OOM kill of the opener (journal of the unit, dmesg)" "$oom"
journalctl -b --no-pager -u neo-unlock-open.service 2>/dev/null | tail -n 8 | cut -c1-200 | sed 's/^/    opener: /'
