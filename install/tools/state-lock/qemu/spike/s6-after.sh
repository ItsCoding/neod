#!/bin/bash
# Spike S6: after a power cut during `reencrypt --init-only` or `--resume-only` (guest "s6", freshly booted): what is on the disk, what does `cryptsetup open` do,
# is the file system clean, is the data intact, can the pass be finished.
set -u
dev="/dev/$(lsblk -dn -o NAME,SERIAL | awk '$2 == "NEOEXTRA000001" { print $1 }')1"
PW='spike-pw-0123456789'
install -m 0600 /dev/null /run/s6.key
printf '%s' "$PW" >/run/s6.key
echo "=== what is on the partition"
blkid "$dev"
if cryptsetup isLuks "$dev"; then
	echo "LUKS header present"
	cryptsetup luksDump "$dev" | grep -E 'Version|Requirements|Data segments|^  [0-9]: |offset|length|flags' | head -24
else
	echo "NO LUKS header"
fi
echo "=== cryptsetup open (key file)"
cryptsetup open --key-file=/run/s6.key "$dev" neo-root 2>&1
echo "open rc=$?"
dmsetup table neo-root 2>&1 | cut -c1-110
echo "=== fsck of what the mapping (or the raw partition) shows"
tgt=/dev/mapper/neo-root
[ -e "$tgt" ] || tgt="$dev"
e2fsck -fn "$tgt" 2>&1 | tail -4
mkdir -p /mnt/s6
mount -o ro "$tgt" /mnt/s6 2>&1
(cd /mnt/s6 && sha256sum -c --quiet /root/s6-manifest.txt >/root/verify.out 2>&1)
info S6 "manifest check on $tgt: rc=$? ($(wc -l </root/s6-manifest.txt) files, $(grep -c -v ': OK' /root/verify.out) problem lines)"
umount /mnt/s6 2>/dev/null
if cryptsetup isLuks "$dev" && cryptsetup luksDump "$dev" | grep -q 'online-reencrypt'; then
	echo "=== reencryption still marked in the header: resume it to the end"
	cryptsetup close neo-root 2>/dev/null
	cryptsetup open --key-file=/run/s6.key "$dev" neo-root 2>&1
	t0=$(date +%s)
	cryptsetup reencrypt --resume-only --key-file=/run/s6.key --progress-json --progress-frequency=20 "$dev" 2>&1 | tail -2
	info S6 "resume to the end took $(($(date +%s) - t0)) s, rc=$?"
	cryptsetup luksDump "$dev" | grep -E 'Requirements|Data segments' | head -3
	e2fsck -fn /dev/mapper/neo-root 2>&1 | tail -2
	mount -o ro /dev/mapper/neo-root /mnt/s6
	(cd /mnt/s6 && sha256sum -c --quiet /root/s6-manifest.txt >/root/verify.out 2>&1)
	info S6 "manifest check after the resume: rc=$? ($(grep -c -v ': OK' /root/verify.out) problem lines)"
	umount /mnt/s6
fi
