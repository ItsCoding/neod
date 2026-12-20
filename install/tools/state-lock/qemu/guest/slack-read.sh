#!/bin/bash
# Item 154 (review 15, N3): the bytes of the old root that no partition covers after the conversion are zeros. Run as root on the converted host (locked or unlocked).
# The disk's partitions are read from sysfs; the gaps (before the first partition, between partitions, behind the last one up to the last usable sector) are read
# raw and compared with zeros. The conversion zeroes [the shrunk root's end + 1, the new partition's start - 1] and [the new partition's end + 1, the old root's end];
# the first MiB and the GPT's own sectors are not part of the old root and are skipped.
set -u
part="$(findmnt -no SOURCE / | head -1)"
disk="/dev/$(lsblk -no PKNAME "$part" | head -1)"
total=$(cat "/sys/class/block/$(basename "$disk")/size")
last=$((total - 34))
nonzero=0
gaps=""
prev_end=2047 # sectors: the first MiB is the partition table and the like
for p in $(ls "/sys/class/block/$(basename "$disk")" | grep -E "^$(basename "$disk")p?[0-9]+$" | sort -V); do
	s=$(cat "/sys/class/block/$(basename "$disk")/$p/start")
	z=$(cat "/sys/class/block/$(basename "$disk")/$p/size")
	if [ "$s" -gt $((prev_end + 1)) ]; then gaps="$gaps $((prev_end + 1)):$((s - 1))"; fi
	prev_end=$((s + z - 1))
done
if [ "$last" -gt "$prev_end" ]; then gaps="$gaps $((prev_end + 1)):$last"; fi
for g in $gaps; do
	from="${g%%:*}"
	to="${g##*:}"
	n=$((to - from + 1))
	canary="$(dd if="$disk" bs=512 skip="$from" count="$n" 2>/dev/null | tr '\0' '\n' | grep -a -c NEOCANARY || true)"
	# cmp of the range with zeros; "differ" in the output means a nonzero byte
	if dd if="$disk" bs=512 skip="$from" count="$n" 2>/dev/null | cmp -s - <(head -c $((n * 512)) /dev/zero); then
		info 154 "sectors $from..$to ($n sectors, $((n * 512)) bytes): all zero, $canary canary lines"
	else
		nonzero=$((nonzero + 1))
		fail 154 "sectors $from..$to ($n sectors): NOT all zero ($canary canary lines)"
	fi
done
[ "$nonzero" -eq 0 ] && pass 154 "every byte of $disk outside its partitions and behind the first MiB (gaps:${gaps:- none}) is zero"
