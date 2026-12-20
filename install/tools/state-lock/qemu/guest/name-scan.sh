#!/bin/bash
# Items 15, 102 (S11): the raw DISK (every partition, free blocks, journals, old data too; the encrypted partition only as ciphertext) is searched for the names of the test
# stack, volumes, machine, share and images. Zero bytes become line ends so that grep does not take the whole device for one line. Run on the converted host.
# E3b fix round 1: the whole disk (the old root once covered the space that is the new partition now), with the byte offset of every hit, and every hit is mapped to what it
# sits in (debugfs icheck / ncheck on the root file system): outside the file system (before the partition or behind its end: the margin and the new partition), a free block, or a file.
#
# The names also stand in neo's own code, its test fixtures and in the docker binary (`secret` + `stack [OPTIONS]` side by side in its string table), so a hit in a file of
# the installed release or the system is no leak. A hit is a LEAK when it sits in a free block, outside the file system (before the partition or behind its end: the margin and the new partition), or in any other file. PASS = no leak.
# The hits go to /run/name-scan-hits.txt (tmpfs: the scan runs on a LOCKED host, where /var/tmp is the root's own folder on the disk being scanned, and the list names test names; review 15, N8). Prints CHECK lines.
set -u
part="$(findmnt -no SOURCE / | head -1)"
disk="/dev/$(lsblk -no PKNAME "$part" | head -1)"
pstart=$(( $(cat "/sys/class/block/$(basename "$part")/start") * 512 ))
bsize="$(dumpe2fs -h "$part" 2>/dev/null | sed -n 's/^Block size: *//p')"
blocks="$(dumpe2fs -h "$part" 2>/dev/null | sed -n 's/^Block count: *//p')"
pat='secretstack|secretvm|secretshare|busybox:1.37|neo-restic|NEOCANARY'
ALLOWED='^/(opt/neo/releases|usr/bin/docker|usr/lib|usr/share|usr/local)'
start=$(date +%s)
tr '\0' '\n' <"$disk" | LC_ALL=C grep -a -b -o -E ".{0,30}($pat).{0,30}" >/run/name-scan-hits.txt
secs=$(( $(date +%s) - start ))
hits="$(wc -l </run/name-scan-hits.txt | tr -d ' ')"
info 15 "scanned $disk (root $part, starts at byte $pstart, blocks of $bsize) in $secs s: $hits hits of $pat, of them NEOCANARY: $(grep -a -c NEOCANARY /run/name-scan-hits.txt)"
awk -F: -v ps="$pstart" -v bs="$bsize" -v nb="$blocks" '{ o = $1 - ps; if (o < 0) print "OUTSIDE", $1; else if (o / bs >= nb) print "OUTSIDE", $1; else printf "%d %d\n", o / bs, $1 }' /run/name-scan-hits.txt | sort -n >/run/name-scan-blocks.txt
outside="$(grep -c OUTSIDE /run/name-scan-blocks.txt)"
grep -v OUTSIDE /run/name-scan-blocks.txt | awk '{ print $1 }' | sort -un >/run/name-scan-b.txt
debugfs -R "icheck $(tr '\n' ' ' </run/name-scan-b.txt)" "$part" >/run/name-scan-icheck.txt 2>/dev/null
free_blocks="$(grep -c 'not found' /run/name-scan-icheck.txt)"
awk 'NR > 1 && !/not found/ { print $2 }' /run/name-scan-icheck.txt | sort -un >/run/name-scan-inodes.txt
debugfs -R "ncheck -c $(tr '\n' ' ' </run/name-scan-inodes.txt)" "$part" 2>/dev/null | sed 1d >/run/name-scan-ncheck.txt
# inodes that have no path (the journal, deleted files) count as leaks, as does any path outside ALLOWED
nopath=0
for i in $(cat /run/name-scan-inodes.txt); do grep -q "^ *${i}[[:space:]]" /run/name-scan-ncheck.txt || nopath=$((nopath + 1)); done
badfiles="$(awk '{ print $2 }' /run/name-scan-ncheck.txt | grep -vE "$ALLOWED" | head -5 | tr '\n' ' ')"
byfolder="$(awk '{ print $2 }' /run/name-scan-ncheck.txt | sed -E 's#^(/[^/]+/[^/]+/[^/]+).*#\1#' | sort | uniq -c | sort -rn | head -6 | tr -s ' ' | tr '\n' ';')"
info 15 "the hits sit in $(wc -l </run/name-scan-b.txt | tr -d ' ') blocks: free blocks $free_blocks, outside the file system (before the partition or behind its end: the margin and the new partition) $outside hits, inodes without a path $nopath, files by folder: $byfolder"
for item in 15 102; do
	if [ "$free_blocks" -eq 0 ] && [ "$outside" -eq 0 ] && [ "$nopath" -eq 0 ] && [ -z "$badfiles" ]; then
		pass "$item" "raw scan of the whole disk $disk for the test names: $hits hits, every one in a file of the installed release or the system (none in a free block, the journal, outside the file system (before the partition or behind its end: the margin and the new partition) or in another file; $byfolder)"
	else
		fail "$item" "raw scan of $disk: $hits hits, leaks: free blocks $free_blocks, outside root $outside, no path $nopath, other files '$badfiles'; first free-block hits: $(awk 'NR == FNR { if (/not found/) { split($0, a, "\t"); f[a[1]] = 1 }; next } ($1 in f) { print $2 }' /run/name-scan-icheck.txt /run/name-scan-blocks.txt | head -2 | while read -r off; do grep -a -m1 "^$off:" /run/name-scan-hits.txt | cut -c1-80; done | tr '\n' '|')"
	fi
done
