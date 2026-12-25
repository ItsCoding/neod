#!/bin/bash
# Spike S7 on the guest "s6": resize2fs shrink of a 20 GiB ext4 whose data sits in the LAST block groups, by 1 GiB + 32 MiB.
#   s7.sh prep      wipes the scratch disk, one 20 GiB partition, ext4, 19 x 1 GiB fallocated files, the last 4 filled with random data, the first 15 deleted
#   s7.sh run       e2fsck -fy, then resize2fs (timed; log /root/s7-resize.log); then e2fsck -fn and the manifest
#   s7.sh bg        starts resize2fs in the background and returns at once (for a power cut); log /root/s7-resize.log
#   s7.sh after     after a power cut: e2fsck -fn (as found), e2fsck -fy, manifest check, resize2fs again
set -u
dev="/dev/$(lsblk -dn -o NAME,SERIAL | awk '$2 == "NEOEXTRA000001" { print $1 }')1"
newblocks_of() { # blocks of the fs now, minus 1 GiB + 32 MiB
	local n
	n=$(dumpe2fs -h "$dev" 2>/dev/null | awk '/^Block count:/ { print $3 }')
	echo $((n - 270336))
}
case "${1:?mode}" in
prep)
	umount /mnt/s6 2>/dev/null
	cryptsetup close neo-root 2>/dev/null
	wipefs -a "${dev%1}" >/dev/null
	sgdisk -Z "${dev%1}" >/dev/null
	sgdisk -n 1:2048:+20G -t 1:8300 -c 1:neo-spike "${dev%1}" >/dev/null
	partprobe "${dev%1}"
	udevadm settle
	mkfs.ext4 -q -F -L neodata "$dev"
	mkdir -p /mnt/s6
	mount "$dev" /mnt/s6
	for i in $(seq 1 19); do fallocate -l 1G "/mnt/s6/f$i"; done
	for i in 16 17 18 19; do dd if=/dev/urandom of="/mnt/s6/f$i" bs=1M count=1024 conv=notrunc status=none; done
	sync
	(cd /mnt/s6 && sha256sum f16 f17 f18 f19) >/root/s7-manifest.txt
	rm -f /mnt/s6/f{1..15}
	sync
	info S7 "fs: $(df -h --output=size,used,avail /mnt/s6 | tail -1)"
	filefrag -v /mnt/s6/f19 | tail -3
	filefrag -v /mnt/s6/f16 | sed -n '4,6p'
	blocks=$(dumpe2fs -h "$dev" 2>/dev/null | awk '/^Block count:/ { print $3 }')
	info S7 "block count $blocks; the shrink target would be $((blocks - 270336))"
	umount /mnt/s6
	;;
run)
	e2fsck -fy "$dev" | tail -1
	nb=$(newblocks_of)
	t0=$(date +%s)
	resize2fs -p "$dev" "$nb" 2>&1 | tail -3
	info S7 "resize2fs to $nb blocks took $(($(date +%s) - t0)) s"
	e2fsck -fn "$dev" | tail -2
	mkdir -p /mnt/s6
	mount -o ro "$dev" /mnt/s6
	(cd /mnt/s6 && sha256sum -c /root/s7-manifest.txt)
	umount /mnt/s6
	;;
bg)
	e2fsck -fy "$dev" | tail -1
	nb=$(newblocks_of)
	echo "$nb" >/root/s7-nb
	nohup resize2fs -p "$dev" "$nb" >/root/s7-resize.log 2>&1 &
	sleep 2
	cat /root/s7-resize.log | tr '\r' '\n' | tail -2
	;;
after)
	info S7 "e2fsck -fn as found:"
	e2fsck -fn "$dev" 2>&1 | tail -12
	info S7 "e2fsck -fy:"
	e2fsck -fy "$dev" 2>&1 | tail -12
	e2fsck -fn "$dev" 2>&1 | tail -2
	mkdir -p /mnt/s6
	mount -o ro "$dev" /mnt/s6 && (cd /mnt/s6 && sha256sum -c /root/s7-manifest.txt)
	umount /mnt/s6
	info S7 "fs block count now: $(dumpe2fs -h "$dev" 2>/dev/null | awk '/^Block count:/ { print $3 }') (target $(cat /root/s7-nb 2>/dev/null))"
	;;
esac
