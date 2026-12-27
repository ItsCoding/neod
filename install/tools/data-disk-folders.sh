#!/usr/bin/env bash
# The mount folders of data disks (Disk > Drives), disk1 to disk8 below the slot root. Stage 63 and uninstall.sh run this in a
# mount namespace of its own:
#   unshare --mount --propagation private -- bash data-disk-folders.sh make <slot root>
#   unshare --mount --propagation private -- bash data-disk-folders.sh remove <slot root> <unit folder>
# It reaches the folders through a bind of the root that leaves out what is mounted in it, so it always changes the folder on
# the system disk and never the top folder of a data disk.
#   make    every folder is there, root's, and immutable while empty: nothing is written in the place of a disk that is away
#   remove  an empty folder with no mount unit and nothing mounted on it goes
# Exit 3: a folder could not be made immutable (the file system has no such flag).
set -euo pipefail
# shellcheck source=../lib.sh
. "${BASH_SOURCE[0]%/*}/../lib.sh"

mode="$1" root="$2" units="${3:-}"
view="$(mktemp -d)"
bound=0
leave() {
	[ "$bound" -eq 0 ] || umount "$view"
	rmdir "$view"
}
trap leave EXIT
mount --bind -- "$root" "$view"
bound=1

failed=0
for n in 1 2 3 4 5 6 7 8; do
	dir="$view/disk$n" shown="$root/disk$n"
	case "$mode" in
	make)
		if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
			mkdir -m 0755 -- "$dir"
			echo "made $shown"
		fi
		if [ -L "$dir" ] || [ ! -d "$dir" ]; then
			echo "$shown is not a folder and was left alone"
		elif [ -n "$(ls -A -- "$dir")" ]; then
			echo "$shown holds something: move it away and run the installer again, until then neod does not use that place"
		elif ! lsattr -d -- "$dir" 2>/dev/null | cut -d' ' -f1 | grep -q i; then
			chattr +i -- "$dir" 2>/dev/null || failed=1
		fi
		;;
	remove)
		[ -d "$dir" ] && [ ! -L "$dir" ] || continue
		[ ! -e "$units/srv-disks-disk$n.mount" ] || continue
		! data_disk_mounted "$shown" || continue
		# also from a folder that stays, so that its owner can empty it
		chattr -i -- "$dir" 2>/dev/null || true
		if [ -n "$(ls -A -- "$dir")" ]; then
			echo "$shown is not empty and stays"
		else
			rmdir -- "$dir" 2>/dev/null || echo "$shown could not be removed"
		fi
		;;
	esac
done
[ "$failed" -eq 0 ] || exit 3
