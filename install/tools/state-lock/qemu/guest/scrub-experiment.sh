#!/bin/bash
# E3b fix round 1, I1: why do 7 blocks of old container configs survive the scrub of step 4 (raw scan after the conversion)? An experiment on a throwaway ext4 image in the volume
# (loop device): write many small and a few big files that carry a marker, delete them, then fill the free space with zeros the way scrub_root does (dd until ENOSPC, sync, rm),
# and count the marker in the raw image after each pass. Run as root in the guest (needs ~4 GiB free in /var/tmp). Prints CHECK lines for item 145.
set -u
IMG=/var/tmp/scrub-exp.img
MNT=/var/tmp/scrub-exp.mnt
rm -f "$IMG"
mkdir -p "$MNT"
truncate -s 2G "$IMG"
LOOP="$(losetup --find --show "$IMG")"
cleanup() { umount "$MNT" 2>/dev/null; losetup -d "$LOOP" 2>/dev/null; rm -f "$IMG"; rmdir "$MNT" 2>/dev/null; }
trap cleanup EXIT
mkfs.ext4 -q -F -b 4096 "$LOOP"
mount "$LOOP" "$MNT"
# the root of the NUC was a normal ext4: a mix of small files (container configs ~5 KB), medium ones and a few big ones, written and removed in rounds so that the free space is fragmented
for round in 1 2 3; do
	mkdir -p "$MNT/r$round"
	for i in $(seq 1 1500); do
		head -c 4000 /dev/zero | tr '\0' 'x' | sed "s/^/SECRETMARK-$round-$i /" >"$MNT/r$round/c$i.json"
	done
	for i in 1 2 3; do { head -c 3000000 /dev/zero | tr '\0' 'y'; echo SECRETMARK-big-$round-$i; } >"$MNT/r$round/big$i"; done
	[ "$round" = 3 ] || rm -rf "$MNT/r$round"
done
sync
rm -rf "$MNT/r3"
sync
umount "$MNT"
count() { tr '\0' '\n' <"$IMG" | LC_ALL=C grep -a -c 'SECRETMARK' || true; }
info 145 "experiment: markers in the raw image after writing and deleting: $(count)"
# the scrub as convert.sh does it: e2fsck -fD, journal off, mount, fill, sync, rm
e2fsck -f -D -p "$LOOP" >/dev/null 2>&1
tune2fs -O ^has_journal "$LOOP" >/dev/null 2>&1
mount "$LOOP" "$MNT"
# argument resv0: ext4 keeps reserved_clusters (up to 4096 clusters) that no write can use, even root's: set to 0 for this mount before the first fill
resv="/sys/fs/ext4/$(basename "$LOOP")/reserved_clusters"
info 145 "experiment: reserved_clusters of the mount is $(cat "$resv" 2>&1)"
if [ "${1:-}" = resv0 ]; then echo 0 >"$resv" && info 145 "experiment: reserved_clusters set to $(cat "$resv")"; fi
err="$(LC_ALL=C dd if=/dev/zero of="$MNT/.neo-zero-fill" bs=1M 2>&1 >/dev/null)"
case "$err" in *"No space left"*) info 145 "experiment: the fill ended with ENOSPC; df says $(df -B1 --output=avail "$MNT" | tail -1 | tr -d ' ') bytes still available" ;; *) fail 145 "experiment: dd ended with: $err" ;; esac
sync
info 145 "experiment: after the FIRST fill (file still there, nothing removed): $(umount "$MNT" && count) markers"
mount "$LOOP" "$MNT"
rm -f "$MNT/.neo-zero-fill"
sync
umount "$MNT"
info 145 "experiment: after the fill file was removed (convert.sh's order): $(count) markers left"
# a second pass of the same: what an extra pass would catch
mount "$LOOP" "$MNT"
err="$(LC_ALL=C dd if=/dev/zero of="$MNT/.neo-zero-fill" bs=1M 2>&1 >/dev/null)"
sync
rm -f "$MNT/.neo-zero-fill"
sync
umount "$MNT"
info 145 "experiment: after a SECOND fill pass: $(count) markers left"
