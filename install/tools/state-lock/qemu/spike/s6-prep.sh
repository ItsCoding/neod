#!/bin/bash
# Spike S6/S7 prep (guest "s6"): the scratch disk (serial NEOEXTRA000001) gets one GPT partition of GIB GiB with ext4 holding planted files; the
# manifest (sha256 of every file) goes to /root/s6-manifest.txt on the OTHER disk. Args: GIB [DATA_GIB]
set -eu
gib="${1:?GiB}"
data_gib="${2:-3}"
dev="/dev/$(lsblk -dn -o NAME,SERIAL | awk '$2 == "NEOEXTRA000001" { print $1 }')"
[ -b "$dev" ] || { echo "no scratch disk"; exit 1; }
info S6 "scratch disk $dev $(lsblk -dn -o SIZE "$dev")"
umount "${dev}1" 2>/dev/null || true
wipefs -a "$dev" >/dev/null
sgdisk -Z "$dev" >/dev/null
sgdisk -n "1:2048:+${gib}G" -t 1:8300 -c 1:neo-spike "$dev" >/dev/null
partprobe "$dev"
udevadm settle
mkfs.ext4 -q -F -L neodata -E lazy_itable_init=0 "${dev}1"
mkdir -p /mnt/s6
mount "${dev}1" /mnt/s6
mkdir -p /mnt/s6/data
n=$((data_gib * 100))
t0=$(date +%s)
for i in $(seq 1 "$n"); do
	# a tenth random, the rest text: random data keeps the qcow2 honest, text keeps the planting fast under TCG
	if [ $((i % 10)) = 0 ]; then head -c 10485760 /dev/urandom >"/mnt/s6/data/f$i.bin"; else yes "spike-file-$i" | head -c 10485760 >"/mnt/s6/data/f$i.bin" || true; fi
done
# a few small files and a symlink, a sparse file
for i in $(seq 1 200); do echo "small $i" >"/mnt/s6/data/small$i.txt"; done
ln -s data/f10.bin /mnt/s6/link
truncate -s 100M /mnt/s6/sparse.img
sync
info S6 "planted $(du -sh /mnt/s6 | awk '{ print $1 }') in $(( $(date +%s) - t0 )) s"
(cd /mnt/s6 && find . -type f -print0 | sort -z | xargs -0 sha256sum) >/root/s6-manifest.txt
wc -l /root/s6-manifest.txt
umount /mnt/s6
e2fsck -fn "${dev}1" | tail -1
blkid "${dev}1"
dumpe2fs -h "${dev}1" 2>/dev/null | grep -E 'Block count|Block size|Free blocks|Filesystem UUID'
blockdev --getsize64 "${dev}1"
