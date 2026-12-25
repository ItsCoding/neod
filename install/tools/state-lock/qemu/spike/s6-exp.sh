#!/bin/bash
# Spike S6/S7 steps on the guest "s6" (scratch disk serial NEOEXTRA000001, partition 1 = ext4 "neodata", manifest in /root/s6-manifest.txt).
#   s6-exp.sh shrink            e2fsck + resize2fs by 32 MiB
#   s6-exp.sh init              cryptsetup reencrypt --encrypt --init-only --reduce-device-size 32m (timed), dumps
#   s6-exp.sh open              cryptsetup open (key from /run/s6.key) + mount on /mnt/s6
#   s6-exp.sh resume            starts the online pass in the background (log /root/reenc.log, progress json every 5 s)
#   s6-exp.sh offline-resume    --resume-only with the volume NOT open (log /root/reenc.log)
#   s6-exp.sh status            progress + luksDump summary
#   s6-exp.sh verify            mount through the mapper and compare with the manifest, e2fsck -fn
#   s6-exp.sh mid               luksAddKey + luksHeaderBackup while the pass is unfinished
set -u
dev="/dev/$(lsblk -dn -o NAME,SERIAL | awk '$2 == "NEOEXTRA000001" { print $1 }')1"
PW='spike-pw-0123456789'
install -m 0600 /dev/null /run/s6.key
printf '%s' "$PW" >/run/s6.key
now() { date +%s.%N | cut -c1-14; }
case "${1:?mode}" in
shrink)
	umount /mnt/s6 2>/dev/null
	bytes=$(blockdev --getsize64 "$dev")
	blocks=$(((bytes - 33554432) / 4096))
	e2fsck -fy "$dev" | tail -2
	t0=$(date +%s)
	resize2fs "$dev" "${blocks}" 2>&1 | tail -2
	info S6 "resize2fs to $blocks blocks (32 MiB less) took $(($(date +%s) - t0)) s"
	e2fsck -fn "$dev" | tail -1
	blkid "$dev"
	;;
init)
	t0=$(date +%s)
	cryptsetup reencrypt --encrypt --type luks2 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000 --init-only --reduce-device-size 32m --key-file=- "$dev" neo-root </run/s6.key
	rc=$?
	info S6 "reencrypt --init-only rc=$rc took $(($(date +%s) - t0)) s"
	cryptsetup luksDump "$dev" | sed -n '1,60p'
	blkid "$dev"
	ls -la /dev/mapper/ | grep neo-root
	;;
open)
	[ -e /dev/mapper/neo-root ] || cryptsetup open --key-file=/run/s6.key "$dev" neo-root
	rc=$?
	info S6 "cryptsetup open rc=$rc"
	blkid /dev/mapper/neo-root
	ls -la /dev/disk/by-uuid/ | grep -E 'neo-root|8b53124a|dm-'
	dmsetup table neo-root | cut -c1-120
	mkdir -p /mnt/s6
	mount /dev/mapper/neo-root /mnt/s6 2>&1
	df -h /mnt/s6 | tail -1
	;;
resume)
	nohup cryptsetup reencrypt --resume-only --key-file=/run/s6.key --progress-json --progress-frequency=5 "$dev" >/root/reenc.log 2>&1 &
	sleep 8
	tail -c 400 /root/reenc.log
	;;
offline-resume)
	nohup cryptsetup reencrypt --resume-only --key-file=/run/s6.key --progress-json --progress-frequency=5 "$dev" >/root/reenc.log 2>&1 &
	sleep 8
	tail -c 400 /root/reenc.log
	;;
status)
	tail -c 300 /root/reenc.log
	echo
	pgrep -a cryptsetup | cut -c1-100
	cryptsetup luksDump "$dev" | grep -E 'Version|Data segments|offset|length|Segments|Keyslots|requirement|Requirements|reencrypt|state|flags' | head -30
	;;
mid)
	printf '%s' 'second-pw-0123456789' >/run/s6.key2
	printf '%s' "$PW" | cryptsetup luksAddKey --key-file=- --new-keyfile=/run/s6.key2 --pbkdf pbkdf2 --pbkdf-force-iterations 1000 "$dev"
	info S6 "luksAddKey mid-pass rc=$?"
	cryptsetup luksHeaderBackup "$dev" --header-backup-file /root/hdr-mid.img
	info S6 "luksHeaderBackup mid-pass rc=$? size=$(stat -c %s /root/hdr-mid.img 2>/dev/null)"
	cryptsetup luksDump "$dev" | grep -E 'Keyslots|^  [0-9]: ' | head
	cryptsetup luksOpen --test-passphrase --key-file=/run/s6.key2 "$dev"
	info S6 "second key opens (test-passphrase) rc=$?"
	;;
verify)
	umount /mnt/s6 2>/dev/null
	[ -e /dev/mapper/neo-root ] || cryptsetup open --key-file=/run/s6.key "$dev" neo-root
	e2fsck -fn /dev/mapper/neo-root | tail -2
	mkdir -p /mnt/s6
	mount -o ro /dev/mapper/neo-root /mnt/s6
	(cd /mnt/s6 && sha256sum -c --quiet /root/s6-manifest.txt >/root/verify.out 2>&1)
	info S6 "manifest check rc=$? ($(wc -l </root/s6-manifest.txt) files, $(grep -c -v ': OK' /root/verify.out) problem lines)"
	umount /mnt/s6
	;;
*) echo "unknown mode"; exit 1 ;;
esac
