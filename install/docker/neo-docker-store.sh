#!/usr/bin/env bash
# Docker's images, layers and build cache (/var/lib/containerd) on a data disk of neod: puts <disk>/neod/docker/containerd over the usual path
# before containerd starts, and nothing else in its place. Without the move (Disk > Drives) nothing runs this.
#   neo-docker-store.sh up <slot> <device>   ExecStart of neo-docker-store.service: checks the disk, then binds
#   neo-docker-store.sh down                 ExecStop: takes the bind off again
#   neo-docker-store.sh check                ExecStartPre of containerd: fails unless the bind the unit names is in place
#   neo-docker-store.sh aside                sets the store of the system disk aside, as `up` does
#   neo-docker-store.sh back new|old         puts the copy containerd.neo-new or containerd.neo-old of the system disk into use there
# Runs as root from systemd or from neod's root helper. The unit, its drop-ins and this file are neod's own: no file of a package is changed.
#
# A unit and not a var-lib-containerd.mount: systemd has one unit per mount point, and with the state lock /var/lib/containerd is a mount
# already (state-lock/binds.sh), so that unit would count as mounted and never mount anything. This bind goes on top of that one.
#
# The store of the system disk lies in $BASE/containerd: /var/lib, or its place on the encrypted volume. `up` sets it aside as
# containerd.neo-old by an exchange of the two names, so there is a folder containerd at every moment (binds.sh refuses a volume that lost one).
# Nothing here removes a file: only empty folders go. With an older copy there already, that one becomes containerd.neo-older: the note beside them
# (which containers there were) is always about the one that was in use last.
#
# NEO_DOCKER_STORE_ROOT is put in front of the absolute paths by tests only.
set -euo pipefail

ROOT="${NEO_DOCKER_STORE_ROOT:-}"
STORE="$ROOT/var/lib/containerd"
DISKS="$ROOT/srv/disks"
INSIDE=/neod/docker/containerd
MOUNTS="${NEO_DOCKER_STORE_MOUNTS:-/proc/self/mountinfo}"
UNIT="$ROOT/etc/systemd/system/neo-docker-store.service"
STATE="$ROOT/srv/neo-state"
LOCKED=0
[ ! -e "$ROOT/etc/neo/state-lock.conf" ] || LOCKED=1
if [ "$LOCKED" = 1 ]; then BASE="$STATE/binds/var/lib"; else BASE="$ROOT/var/lib"; fi

say() { printf 'neo-docker-store: %s\n' "$*"; }
die() {
	printf 'neo-docker-store: %s\n' "$*" >&2
	exit 1
}

# "<major:minor> <folder in that file system>" of what lies on top at a path; nothing when it is no mount point.
top_at() {
	awk -v p="$1" '$5 == p { found = $3 " " $4 } END { if (found != "") print found }' "$MOUNTS"
}
empty() { [ -z "$(ls -A -- "$1")" ]; }
# A real folder of root's: no link, no file, nobody else's.
own_dir() { [ ! -L "$1" ] && [ -d "$1" ] && [ "$(stat -c %u -- "$1")" = "$(id -u)" ]; }

# The number of the device that must be mounted at the slot, or the reason why not.
disk_number() {
	local slot="$1" device="$2" top number dir
	[[ "$slot" =~ ^disk[1-8]$ ]] || die "bad place '$slot'"
	[[ "$device" =~ ^/dev/(mapper/neo-disk[1-8]|disk/by-uuid/[0-9a-f-]{36})$ ]] || die "bad device '$device'"
	top="$(top_at "$DISKS/$slot")"
	number="$(lsblk -dnro MAJ:MIN -- "$device" 2>/dev/null | tr -d ' ')" || number=""
	if [ -z "$top" ] || [ -z "$number" ] || [ "$top" != "$number /" ]; then
		die "The disk at /srv/disks/$slot is not connected, and Docker's images are on it: Docker does not start. Connect the disk, or go back to the system disk (neod: Disk > Drives, or: sudo neo disks docker system)"
	fi
	for dir in "$DISKS/$slot/neod" "$DISKS/$slot/neod/docker" "$DISKS/$slot$INSIDE"; do
		own_dir "$dir" || die "$dir is not a folder of root: Docker does not start on it"
	done
	if empty "$DISKS/$slot$INSIDE"; then die "$DISKS/$slot$INSIDE is empty: Docker does not start on it"; fi
	printf '%s' "$number"
}

# With the state lock: the volume is open and its own bind is there.
base_ready() {
	if [ "$LOCKED" = 1 ]; then
		[ -n "$(top_at "$STATE")" ] || die "the encrypted system is still locked"
		[ -n "$(top_at "$STORE")" ] || die "$STORE is not bound (neo-state-binds.service)"
	fi
	own_dir "$BASE/containerd" || die "$BASE/containerd is not a folder of root"
}

# After two names on the volume were exchanged, its bind still shows the folder it was made for: made again.
bind_state_again() {
	[ "$LOCKED" = 1 ] || return 0
	umount -- "$STORE" || die "$STORE is in use"
	mount --bind -- "$BASE/containerd" "$STORE" || die "could not bind $BASE/containerd again"
}

# exchange <a> <b>: both are there at every moment, whatever is cut. Flushed before anything relies on it.
exchange() {
	mv --exchange --no-copy -T -- "$1" "$2" || die "could not exchange $1 and $2"
	sync -f "$BASE"
}

# The store of the system disk, from before the move, gets a name of its own. A folder that is empty is what that leaves.
set_aside() {
	local here="$BASE/containerd" old="$BASE/containerd.neo-old" older="$BASE/containerd.neo-older"
	! empty "$here" || return 0
	if [ ! -e "$old" ] && [ ! -L "$old" ]; then mkdir -m 0700 -- "$old"; fi
	own_dir "$old" || die "$old is not a folder of root"
	if ! empty "$old"; then
		if [ -e "$older" ] || [ -L "$older" ]; then
			say "$here is not empty, and there are older copies at $old and $older: all are left as they are"
			return 0
		fi
		mv -T -- "$old" "$older" || die "could not rename $old"
		sync -f "$BASE"
		say "the older copy $old is now $older"
		mkdir -m 0700 -- "$old"
	fi
	chmod --reference="$here" -- "$old"
	exchange "$old" "$here"
	bind_state_again
	say "the store of the system disk is now $old"
}

cmd_up() {
	local number top
	number="$(disk_number "${1:-}" "${2:-}")"
	base_ready
	top="$(top_at "$STORE")"
	if [ "$top" = "$number $INSIDE" ]; then
		say "already in place"
		return 0
	fi
	# the bind of a disk that was pulled out holds nothing any more
	while [ "${top#* }" = "$INSIDE" ] && [ "${top%%:*}" != 0 ] && [ ! -e "$ROOT/sys/dev/block/${top%% *}" ]; do
		umount -l -- "$STORE"
		top="$(top_at "$STORE")"
	done
	if [ "$LOCKED" = 1 ]; then
		case "$top" in "$(top_at "$STATE" | cut -d' ' -f1) "*) ;; *) die "something else is mounted at $STORE" ;; esac
	elif [ -n "$top" ]; then
		die "something else is mounted at $STORE"
	fi
	set_aside
	mount --bind -- "$DISKS/$1$INSIDE" "$STORE" || die "could not bind $DISKS/$1$INSIDE"
	# A data disk is nosuid,nodev, and a bind takes that over. A layer containerd uses without an overlay would have it too, so
	# this path gets what it had on the system disk. Only for this path: the disk itself stays as it is.
	if ! mount -o remount,bind,rw,noatime,suid,dev -- "$STORE" || [ "$(top_at "$STORE")" != "$number $INSIDE" ]; then
		umount -- "$STORE" || true
		die "the disk could not be put at $STORE"
	fi
	say "Docker uses $DISKS/$1$INSIDE"
}

cmd_down() {
	local top try
	for try in 1 2 3 4 5; do
		top="$(top_at "$STORE")"
		[ "${top#* }" = "$INSIDE" ] || return 0
		if [ "${top%%:*}" != 0 ] && [ ! -e "$ROOT/sys/dev/block/${top%% *}" ]; then
			umount -l -- "$STORE" || true
		elif ! umount -- "$STORE"; then
			[ "$try" -eq 5 ] || sleep "${NEO_DOCKER_STORE_WAIT:-1}"
		fi
	done
	[ "$(top_at "$STORE" | cut -d' ' -f2-)" != "$INSIDE" ] || die "$STORE is still in use"
}

cmd_check() {
	local line slot device number
	line="$(sed -n 's/^ExecStart=[^ ]* up //p' "$UNIT" 2>/dev/null)" || line=""
	read -r slot device <<<"$line" || true
	number="$(disk_number "${slot:-}" "${device:-}")"
	[ "$(top_at "$STORE")" = "$number $INSIDE" ] || die "$STORE does not show the disk at /srv/disks/$slot: Docker does not start"
}

cmd_aside() {
	local top
	base_ready
	top="$(top_at "$STORE")"
	[ "${top#* }" != "$INSIDE" ] || die "$STORE still shows the data disk"
	set_aside
	empty "$BASE/containerd" ||
		die "$BASE/containerd could not be set aside: there are older copies at $BASE/containerd.neo-old and $BASE/containerd.neo-older. Delete those you do not need"
}

# Safe to repeat: a cut leaves either the copy under its own name, or the copy in place and an empty folder beside it.
cmd_back() {
	local copy here="$BASE/containerd" top
	case "${1:-}" in new | old) copy="$BASE/containerd.neo-$1" ;; *) die "back what?" ;; esac
	base_ready
	top="$(top_at "$STORE")"
	[ "${top#* }" != "$INSIDE" ] || die "$STORE still shows the data disk"
	if [ -e "$copy" ] || [ -L "$copy" ]; then
		own_dir "$copy" || die "$copy is not a folder of root"
		if ! empty "$copy"; then
			# nothing set the store aside since it was in use here, so it is the later one of the two
			if [ "$1" = old ] && ! empty "$here"; then
				say "$here is the one in use; the older copy at $copy is kept"
				return 0
			fi
			empty "$here" || die "$here is not empty: nothing was changed"
			exchange "$copy" "$here"
			bind_state_again
		fi
		rmdir -- "$copy"
		sync -f "$BASE"
	fi
	if empty "$here"; then die "there is no copy to go back to"; fi
	say "the system disk has Docker's store again"
}

case "${1:-}" in
up) cmd_up "${2:-}" "${3:-}" ;;
down) cmd_down ;;
check) cmd_check ;;
aside) cmd_aside ;;
back) cmd_back "${2:-}" ;;
*) die "usage: neo-docker-store.sh up <slot> <device>|down|check|aside|back new|old" ;;
esac
