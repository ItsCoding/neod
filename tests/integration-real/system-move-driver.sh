#!/usr/bin/env bash
# Runs one command of install/tools/system-move/move.sh against LOOP disks in the dev target (tests/integration-real/system-move.test.ts).
#
#   system-move-driver.sh <install dir> <scratch root> prepare|copy|check|in-use <move.sh options>
#
# `in-use --to <disk>` prints what move_disk_in_use says about the disk: the question prepare asks right before the first write.
#
# What is real: sfdisk, wipefs, blkid, mkfs, cryptsetup (LUKS2, argon2id), rsync, mount, lsblk, the record and the run folder. What is not:
# - `/` is a scratch tree (NEO_CONV_ROOT), never the dev target's own root;
# - the checks about the running host (the disk that / is on, UEFI, Secure Boot, backups, SMART, ...) are switched off: they read facts a loop
#   disk and a container do not have, and tests/unit-scripts/system-move-check.test.ts covers them. The check of the NEW disk (is it empty?) stays;
# - a loop device has no serial: its name stands in for it. The tool accepts loop names only under NEO_CONV_TESTING=1;
# - lsblk calls a whole loop disk `loop`, not `disk`: see the lsblk stand-in below.
set -euo pipefail

INSTALL="$1"
SCRATCH="$2"
CMD="$3"
shift 3

export NEO_CONV_TESTING=1
export NEO_CONV_ROOT="$SCRATCH"
export NEO_MOVE_RESERVE_GIB="${NEO_MOVE_RESERVE_GIB:-4}"
# no udev works the device nodes of the mapper in the dev target: libdevmapper makes them itself
export DM_DISABLE_UDEV=1
# the stand-in for udev: partition nodes appear when partprobe runs
DRIVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$DRIVER_DIR/system-move-shims:$PATH"

# the tool reads /sys and /dev (kernel view of the partitions, the mapper) through the fake root: both point at the real ones
for d in sys dev; do [ -e "$SCRATCH/$d" ] || ln -s "/$d" "$SCRATCH/$d"; done

# shellcheck source=/dev/null
. "$INSTALL/tools/system-move/move.sh"

for chk in chk_disks chk_uefi chk_secure_boot chk_tools chk_boot_settings chk_smart chk_not_encrypted chk_backups chk_fit chk_boot_location chk_unlock_inputs chk_jobs; do
	eval "$chk() { :; }"
done
# lsblk reads labels and ids from the udev database, which the dev target does not fill for loop disks: ask the probe itself
conv_lsfield() {
	local key
	case "$1" in
	SERIAL)
		printf 'LOOP%s' "$(basename "$2")"
		return 0
		;;
	PARTLABEL) key=PART_ENTRY_NAME ;;
	PARTUUID) key=PART_ENTRY_UUID ;;
	PTUUID) key=PTUUID ;;
	PTTYPE) key=PTTYPE ;;
	FSTYPE) key=TYPE ;;
	UUID) key=UUID ;;
	*)
		lsblk -dno "$1" "$2" 2>/dev/null | head -n 1 | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' || true
		return 0
		;;
	esac
	blkid -p -s "$key" -o value -- "$2" 2>/dev/null | head -n 1 || true
}
# move_disk_in_use takes every row of `lsblk -nro TYPE <disk>` that is neither `disk` nor `part` for something that holds the disk. A real new disk's
# own row says `disk`, a loop disk's says `loop`. That one row, the first (the queried device itself), is given as `disk`. Every row below it is passed
# on as it is, so a mapping, an array or a loop device on the disk still shows; no other question to lsblk is changed.
lsblk() {
	if [ "$#" = 3 ] && [ "$1 $2" = "-nro TYPE" ] && [[ "$3" =~ ^/dev/loop[0-9]+$ ]]; then
		command lsblk "$@" | sed '1s/^loop$/disk/'
	else
		command lsblk "$@"
	fi
}

move_refuse_overrides
trap move_on_exit EXIT
parse_disks "$@"
case "$CMD" in
check)
	need_disks
	move_check "$MOVE_FROM" "$MOVE_TO" "$MOVE_MODE" check
	;;
prepare)
	need_disks
	cmd_prepare
	;;
copy) cmd_copy ;;
in-use) move_disk_in_use "$MOVE_TO" ;;
*)
	echo "unknown command $CMD" >&2
	exit 2
	;;
esac
# shellcheck disable=SC2034
CONV_DONE=1
