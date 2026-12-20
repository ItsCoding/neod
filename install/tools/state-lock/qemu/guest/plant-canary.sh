#!/bin/bash
# E3b fix round 1, I1 (5): a CONTROL for the raw scan. The test names of the stacks vanish from the raw disk even when the conversion does not scrub (the QEMU disk is small and
# its free blocks were rewritten by the copy), so "0 hits" alone would prove nothing. This plants a known plaintext in every state path of the root: small files (container-config
# sized, 5 KB), files with long names, a large file, a nested folder with long names; half of them are deleted again at once (the free blocks and directory blocks of a deleted
# file), half stay for the conversion to delete. The marker is NEOCANARY; name-scan.sh counts it. Run on the booted, normal host (phase 1 done: the conversion's final sync
# carries the files to the USB volume and its step 3 deletes them). Prints CHECK lines.
set -u
# A ballast file (fallocate: unwritten extents, nothing is written) takes the first 66 GiB of the file system, so that the canaries are allocated BEHIND the 64 GiB the
# conversion shrinks to: step 4 has to move them down, and the old copies stay in what becomes the new partition (the zeros of step 5 are for those).
ballast=/var/tmp/neo-ballast
fallocate -l 66G "$ballast" || { fail 15 "plant-canary: no ballast"; exit 0; }
paths="/var/lib/neo /var/lib/docker /srv/stacks /home/user /root /var/tmp /var/log /var/lib/libvirt"
total=0
for p in $paths; do
	[ -d "$p" ] || continue
	d="$p/neo-canary-dir-NEOCANARYNAME-$(basename "$p")"
	mkdir -p "$d/nested-NEOCANARYNAME-folder"
	for i in $(seq 1 120); do
		{ printf 'NEOCANARY-%s-%s ' "$p" "$i"; head -c 5000 /dev/zero | tr '\0' 'c'; } >"$d/config-NEOCANARYNAME-$i.json"
		printf 'NEOCANARY-name-%s-%s\n' "$p" "$i" >"$d/nested-NEOCANARYNAME-folder/n-NEOCANARYNAME-$i"
	done
	{ head -c 20000000 /dev/zero | tr '\0' 'z'; echo "NEOCANARY-big-$p"; } >"$d/big-NEOCANARYNAME"
	for i in $(seq 1 60); do rm -f "$d/config-NEOCANARYNAME-$i.json" "$d/nested-NEOCANARYNAME-folder/n-NEOCANARYNAME-$i"; done
	total=$((total + 1))
done
rm -f "$ballast"
sync
pass 15 "plant-canary: NEOCANARY files planted (half deleted again, half left) in $total state paths"
