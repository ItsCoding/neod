#!/bin/bash
# E7: the raw scan of everything of the NEW disk that lies outside the encrypted volume, for the canary token, plus every unpacked initramfs image.
# Run in the guest as root, on any system that can see the new disk (the booted new system, or the old one after the cut-over).
#   name-scan.sh ITEM TOKEN [DISK]       DISK default /dev/nvme0n1
# Scans: p1 (ESP), p2 (/boot), the reserve (the unpartitioned tail), and the ciphertext of p3; then unmkinitramfs of every /boot/initrd.img-* (the new /boot is
# mounted read-only for that when it is not mounted) and a grep of the unpacked tree. Prints CHECK PASS|FAIL lines: 0 hits expected everywhere.
# grep runs with -z: a disk of zeros is one endless line otherwise (measured in M3: plain `grep -a` over a sparse partition is killed).
set -u
item="${1:?item}"
token="${2:?token}"
disk="${3:-/dev/nvme0n1}"
scan() { # label device-or-file [skip_bytes count_bytes]
	local label="$1" src="$2" skip="${3:-}" cnt="${4:-}" n rc broke
	if [ -n "$skip" ]; then
		# a dd that fails feeds grep nothing, which reads as "no hit"
		broke="$(mktemp)"
		rm -f "$broke"
		n="$({ dd if="$src" bs=1M iflag=skip_bytes,count_bytes skip="$skip" count="$cnt" status=none 2>/dev/null || : >"$broke"; } | LC_ALL=C grep -a -z -c -F -- "$token")"
		rc=$?
		if [ -e "$broke" ]; then
			rm -f "$broke"
			fail "$item" "scan of $label failed (dd): the scan proves nothing"
			return
		fi
	else
		n="$(LC_ALL=C grep -a -z -c -F -- "$token" "$src")"
		rc=$?
	fi
	# grep: 0 = found, 1 = none, 2+ = an error (the scan did not run: that is a FAIL, never a pass)
	if [ "$rc" -ge 2 ]; then
		fail "$item" "scan of $label failed (grep exit $rc): the scan proves nothing"
		return
	fi
	if [ "${n:-0}" = 0 ]; then pass "$item" "raw scan of $label: 0 hits of the canary"; else fail "$item" "raw scan of $label: $n hits of the canary (a leak outside the encrypted volume)"; fi
}
scan "the ESP ${disk}p1" "${disk}p1"
scan "/boot ${disk}p2" "${disk}p2"
# the reserve: from the end of the last partition to the end of the disk
end_s="$(sfdisk -d "$disk" | awk -F'[=,: ]+' '/^\/dev/ { for (i = 1; i <= NF; i++) if ($i == "start") s = $(i + 1); for (i = 1; i <= NF; i++) if ($i == "size") z = $(i + 1); e = s + z } END { print e }')"
total_s="$(blockdev --getsz "$disk")"
if [ -n "$end_s" ] && [ "$total_s" -gt "$end_s" ]; then
	scan "the reserve of $disk ($(((total_s - end_s) / 2048)) MiB behind the last partition)" "$disk" "$((end_s * 512))" "$(((total_s - end_s) * 512))"
	info "$item" "reserve scanned: bytes $((end_s * 512)) to $((total_s * 512))"
else
	fail "$item" "no reserve found behind the last partition of $disk (end $end_s, size $total_s sectors)"
fi
scan "the ciphertext ${disk}p3" "${disk}p3"
# the unpacked initramfs images (the new /boot)
mounted=0
if ! findmnt -rn "${disk}p2" >/dev/null 2>&1; then
	mkdir -p /mnt/m5-boot && mount -o ro "${disk}p2" /mnt/m5-boot && mounted=1
	bootdir=/mnt/m5-boot
else
	bootdir="$(findmnt -rno TARGET "${disk}p2" | head -n 1)"
fi
imgs=0
for img in "$bootdir"/initrd.img-*; do
	[ -f "$img" ] || continue
	imgs=$((imgs + 1))
	d="$(mktemp -d /var/tmp/m5-unpack.XXXXXX)"
	if unmkinitramfs "$img" "$d" >/dev/null 2>&1 && [ -n "$(find "$d" -type f | head -n 1)" ]; then
		n="$(LC_ALL=C grep -r -a -z -c -F -- "$token" "$d" 2>/dev/null | awk -F: '{ s += $NF } END { print s + 0 }')"
		if [ "$n" = 0 ]; then pass "$item" "unpacked $(basename "$img"): 0 hits of the canary"; else fail "$item" "unpacked $(basename "$img"): $n hits of the canary"; fi
	else
		fail "$item" "unmkinitramfs failed on $(basename "$img")"
	fi
	rm -rf "$d"
done
[ "$imgs" -gt 0 ] || fail "$item" "no initramfs image under $bootdir"
[ "$mounted" = 0 ] || umount /mnt/m5-boot
# the control: the same pipelines must FIND a token that is really there (a scan that cannot find anything proves nothing)
ctrl=/var/tmp/m5-scan-control.img
dd if=/dev/zero of="$ctrl" bs=1M count=64 2>/dev/null
printf 'x %s-control y' "$token" | dd of="$ctrl" bs=1 seek=41943040 conv=notrunc 2>/dev/null
c1="$(dd if="$ctrl" bs=1M iflag=skip_bytes,count_bytes skip=33554432 count=33554432 status=none | LC_ALL=C grep -a -z -c -F -- "$token")"
c2="$(LC_ALL=C grep -a -z -c -F -- "$token" "$ctrl")"
rm -f "$ctrl"
if [ "$c1" = 1 ] && [ "$c2" = 1 ]; then pass "$item" "control: both scan pipelines find a token planted in 64 MiB of zeros (the scan has teeth)"; else fail "$item" "control: the scan did NOT find the planted token (tail pipeline $c1, whole-file pipeline $c2)"; fi
