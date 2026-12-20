#!/bin/sh
# shellcheck disable=SC2034
# Sourced by select-disk.sh and early.sh inside the Debian installer (busybox ash). How "the target disk was written to" is
# recognised: a checksum of the first MiB of the disk and of each of its partitions, taken before partman starts and
# compared again by the watchdog. A new partition table changes the disk's first MiB; the formatting of /boot and the ESP and
# the wiping of an LVM physical volume (what partman does to the old Ubuntu layout) change the first MiB of a partition.
#
# Only applets that the real netboot initrd's busybox has (checked against the real initrd: dd, md5sum and cut are there,
# cksum and od are NOT). NEO_DEVROOT and NEO_SYSROOT only exist for the tests.
SNAP_FILE=/tmp/neo-target-snap
# md5sum of empty input: what a read that failed looks like
EMPTY_MD5=d41d8cd98f00b204e9800998ecf8427e

snap_sum() { dd if="$1" bs=1048576 count=1 2>/dev/null | md5sum | cut -d' ' -f1; }

# prints "<kernel name> <md5 of its first MiB>" for the disk $1 and for each partition sysfs lists under it. A partition
# whose first MiB cannot be read is left out, and a line "# partition NAME skipped ..." says so (the caller logs it).
snap_take() {
	snap_d="$1"
	echo "$snap_d $(snap_sum "${NEO_DEVROOT:-/dev}/$snap_d")"
	for snap_p in "${NEO_SYSROOT:-}/sys/block/$snap_d/$snap_d"*; do
		[ -d "$snap_p" ] || continue
		snap_n="${snap_p##*/}"
		snap_s="$(snap_sum "${NEO_DEVROOT:-/dev}/$snap_n")"
		if [ -n "$snap_s" ] && [ "$snap_s" != "$EMPTY_MD5" ]; then
			echo "$snap_n $snap_s"
		else
			echo "# partition $snap_n skipped: its first MiB cannot be read, so a change there will not stop the watchdog"
		fi
	done
}

# true when something in the snapshot differs right now; a node that has vanished or cannot be read counts as changed
snap_differs() {
	[ -s "$SNAP_FILE" ] || return 1
	while read -r snap_n snap_s; do
		[ "$(snap_sum "${NEO_DEVROOT:-/dev}/$snap_n")" = "$snap_s" ] || return 0
	done <"$SNAP_FILE"
	return 1
}

# true when the snapshot differs and still differs a moment later: after the installer's partitioning tool closes the disk
# the kernel re-reads the partition table, and the partition nodes can vanish for a few milliseconds before anything has been
# written. A real write is still different after the pause. NEO_SNAP_RECHECK (seconds, default 2) is only for the tests.
snap_changed() {
	snap_differs || return 1
	sleep "${NEO_SNAP_RECHECK:-2}"
	snap_differs
}
