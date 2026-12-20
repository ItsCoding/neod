#!/bin/bash
# Classifies the hits of guest/name-scan.sh (/run/name-scan-hits.txt: "byte offset on the DISK:text") by what they sit in: outside the root partition, a free block of the root
# file system, the journal, or a file (its path). Run as root on the converted, unlocked host (the root is mounted; debugfs reads it read-only). Prints a summary.
set -u
part="$(findmnt -no SOURCE / | head -1)"
pstart=$(( $(cat "/sys/class/block/$(basename "$part")/start") * 512 ))
bsize="$(dumpe2fs -h "$part" 2>/dev/null | sed -n 's/^Block size: *//p')"
H=/run/name-scan-hits.txt
echo "root $part starts at byte $pstart, block size $bsize, $(wc -l <"$H") hits"
awk -F: -v ps="$pstart" -v bs="$bsize" '{ o = $1 - ps; if (o < 0) print "OUTSIDE", $1; else printf "%d %d\n", o / bs, $1 }' "$H" | sort -n >/run/cls-blocks.txt
echo "outside the root partition: $(grep -c OUTSIDE /run/cls-blocks.txt)"
grep -v OUTSIDE /run/cls-blocks.txt | awk '{ print $1 }' | sort -un >/run/cls-b.txt
debugfs -R "icheck $(tr '\n' ' ' </run/cls-b.txt)" "$part" >/run/cls-icheck.txt 2>/dev/null
echo "distinct blocks: $(wc -l </run/cls-b.txt | tr -d ' '); not in any inode (free blocks): $(grep -c 'not found' /run/cls-icheck.txt)"
awk 'NR > 1 && !/not found/ { print $2 }' /run/cls-icheck.txt | sort -un >/run/cls-inodes.txt
echo "inodes: $(tr '\n' ' ' </run/cls-inodes.txt)"
debugfs -R "ncheck -c $(tr '\n' ' ' </run/cls-inodes.txt)" "$part" 2>/dev/null | sed 1d >/run/cls-ncheck.txt
echo "--- inodes with a path:"
cat /run/cls-ncheck.txt | cut -c1-200
echo "--- inodes without a path (journal is inode 8, deleted files, directories of deleted files):"
for i in $(cat /run/cls-inodes.txt); do grep -q "^ *${i}[[:space:]]" /run/cls-ncheck.txt || echo "inode $i: $(debugfs -R "stat <$i>" "$part" 2>/dev/null | sed -n '1p;3p' | tr '\n' ' ' | cut -c1-160)"; done
echo "--- hits by block class: (block, in file/free)"
awk 'NR == FNR { if (/not found/) { split($0, a, "\t"); free[a[1]] = 1 } ; next } { print ($1 in free) ? "FREE" : "FILE" }' /run/cls-icheck.txt /run/cls-blocks.txt | sort | uniq -c
echo "--- the hits in FREE blocks (offset: text):"
awk 'NR == FNR { if (/not found/) { split($0, a, "\t"); free[a[1]] = 1 } ; next } ($1 in free) { print $2 }' /run/cls-icheck.txt /run/cls-blocks.txt | while read -r off; do grep -a -m1 "^$off:" "$H" | cut -c1-120; done
echo "CLASSIFY-DONE"
