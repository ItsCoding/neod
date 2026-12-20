#!/usr/bin/env bash
# neo-disk-image.sh: make a bootable qcow2 image of the disk of a machine that runs Ubuntu (or another Linux) on LVM, so
# that neo can import it as a VM ("New machine" > "Import a disk image"). Run it ON the machine to copy, as root.
#
#   sudo neo-disk-image.sh --out /mnt/nas/images/nuc-ubuntu.qcow2 [--mode live|cold] [--snap-pv /dev/sdX] [--snap-size 25G]
#                          [--src-disk /dev/sda] [--lv VG/LV] [--wipe-snap-pv] [--fix-netplan] [--compress] [--rate-limit 50M]
#                          [--block-copy] [--use-tar] [--skip-fsck] [--yes] [--dry-run]
#
# What it makes: a NEW disk (qcow2) with the same GPT layout as the source disk, raw copies of every partition except the LVM one
# (ESP, /boot), and in the last partition a fresh PV and VG with the SAME names as the source and a root LV of the same size
# holding a copy of the root file system: by default a new ext4 with the SAME UUID, label and features, filled file by file with
# rsync from the snapshot (only the used data is read and written; --block-copy copies the whole LV block by block instead).
# Swap files named in the source's fstab are not copied but recreated (same size, same UUID, empty).
# /etc/fstab, the initramfs and grub therefore keep working. Changes made to the COPY only: Ubuntu names the root device in fstab
# by the LVM UUIDs (dm-uuid-LVM-...), which a new VG cannot have, so that entry becomes /dev/mapper/<vg>-<lv>; an LVM devices file
# (it lists the source's PV id) is renamed; with --fix-netplan the netplan configuration is replaced by DHCP on any NIC.
#
# live: the root LV is mounted and in use. An LVM snapshot of it is taken (its copy-on-write space must not be on the source
#   VG, which is normally fully allocated: give a spare disk or stick with --snap-pv; it becomes a temporary PV of the VG), the
#   snapshot is copied, then snapshot and temporary PV are removed again. /boot and the ESP are remounted read-only for their raw
#   copy and read-write again afterwards.
# cold: run from a live USB with the LV not mounted. The VG is activated (if it is not yet) and the LV is read directly.
#   Without LVM on the source disk (cold only) every partition is copied raw.
#
# What it writes on the source machine: the LVM metadata of the source VG while the snapshot and the temporary PV are added and
# removed (and LVM's own archive/backup copies of it under /etc/lvm), the snapshot's copy-on-write data on the temporary PV, and
# a read-only remount of /boot and the ESP for a moment. No file system data of the source disk is written.
set -euo pipefail
umask 077

TOOL_VERSION=3
# The output of lvs, tune2fs, dumpe2fs, rsync ... is parsed: English messages and a decimal point, whatever the machine's locale.
export LC_ALL=C
# the lock file's descriptor is inherited by every lvm command; they would warn about it
export LVM_SUPPRESS_FD_WARNINGS=1
SNAP_NAME=neo-img-snap
SNAP_TAG=neo-disk-image
SNAP_ABORT_PCT=90
MIB=1048576
PV_ALIGN=$MIB

OUT='' MODE=auto SNAP_PV='' SNAP_SIZE=25G SRC_DISK='' LV_ARG='' RATE=''
VG='' LV='' LV_DEV='' SRC_DEV='' PLAIN=0 PV_IDX=-1 PV_NUM=0
YES=0 DRY=0 WIPE_SNAP_PV=0 COMPRESS=0 SKIP_FSCK=0 BLOCK_COPY=0 USE_TAR=0 FIX_NETPLAN=0 SYNC_F=0
SRC_VG_UUID='' SRC_LV_UUID='' FSTAB_FIXED=0 COPY_KIND=''
# Contents of the pseudo/transient directories stay out of the file copy; the directories themselves are copied with their modes.
RSYNC_EXCLUDES=(--exclude='/proc/*' --exclude='/sys/*' --exclude='/dev/*' --exclude='/run/*' --exclude='/tmp/*')
TAR_EXCLUDES=(--exclude='./proc/*' --exclude='./sys/*' --exclude='./dev/*' --exclude='./run/*' --exclude='./tmp/*')
FS_UUID='' FS_LABEL='' FS_BS='' FS_ISIZE='' FS_INODES='' FS_RESV='' FS_FEATURES='' FS_NEEDS_RECOVERY=0
SWAP_PATHS=() SWAP_SIZES=() SWAP_UUIDS=() SWAP_LOG=''
MODULES_LOADED=() RO_MOUNTS=() P_SHA=()
DEVFILE_NOTE='' NETPLAN_NOTE='' RSYNC_OK=0 RSYNC_WHY='' CACHE_NOTE='' COMPARE_NOTE='' CMP_EXCL=()

# State that the cleanup trap looks at.
WORK='' BIGDIR='' NBD='' COPY_PID='' LOOP='' MNT='' LOOP_DST='' MNT_SRC='' MNT_DST=''
SNAP_CREATED=0 PV_ADDED=0 LV_ACTIVATED=0 LV_RO_SET=0 LV_WAS_RO=0 DONE=0
IMG_BUILD=''
SNAP_PEAK=0 SNAP_ABORT='' SNAP_PCT=0 SNAP_ATTR=''

say() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

usage() {
	cat <<'EOF'
usage: neo-disk-image.sh --out FILE.qcow2 [options]   (as root, on the machine to copy)

  --out FILE        the image to write; must be on a mounted NFS share or another disk, never on the source disk
  --mode MODE       live (root LV mounted, snapshot) | cold (LV not mounted, e.g. from a live USB). Default: live when the
                    LV is mounted, else cold
  --snap-pv DEV     live: a spare disk (>= --snap-size) used as a temporary PV for the snapshot's copy-on-write space.
                    Needed when the VG has no free space. Its previous content is NOT kept.
  --wipe-snap-pv    allow --snap-pv to have a partition table or file system on it (it is wiped after you confirm)
  --snap-size SIZE  copy-on-write space for the snapshot, default 25G. The snapshot fills with every write to the root
                    file system while the copy runs; at 90% the run stops cleanly
  --src-disk DEV    the disk to copy (default: the disk of the VG of the root LV)
  --lv VG/LV        the root logical volume (default: the one mounted on /; needed in cold mode with several LVs)
  --fix-netplan     in the COPY, replace the netplan files (which name the old NIC by MAC address) by DHCP on any NIC
  --compress        compress the image in a second pass (needs room for both files while it runs)
  --block-copy      copy the root LV block by block (all of it, free space included) instead of file by file. The default
                    makes a new ext4 with the same UUID, label and features and copies the files with rsync, so only the
                    used data is read and written (needs ext4 on the root LV; falls back to this for other file systems)
  --use-tar         file copy with tar instead of rsync (used automatically when rsync is not installed)
  --rate-limit R    limit the copy to R per second (e.g. 50M), to spare the NAS or the disk; block copy needs pv
  --skip-fsck       do not run file system checks on the copies and the final check of the root file system
  --yes             do not ask for confirmation
  --dry-run         print every mutating command and do nothing
  -h, --help        this text
EOF
}

# ---- helpers ----

# Runs a mutating command, or only prints it with --dry-run.
run() {
	if [ "$DRY" -eq 1 ]; then
		{
			printf '+'
			printf ' %q' "$@"
			printf '\n'
		} >&2
		return 0
	fi
	"$@"
}

# Like run, with a file as the command's standard input.
run_in() {
	local file="$1"
	shift
	if [ "$DRY" -eq 1 ]; then
		{
			printf '+'
			printf ' %q' "$@"
			printf ' < %q\n' "$file"
		} >&2
		return 0
	fi
	"$@" <"$file"
}

# Dry-run lines that are not a single command go to the same stream as the commands.
plan_note() {
	if [ "$DRY" -eq 1 ]; then printf '%s\n' "$*" >&2; fi
}

confirm() {
	local answer=
	if [ "$YES" -eq 1 ]; then
		say "$1 (--yes)"
		return 0
	fi
	if [ "$DRY" -eq 1 ]; then
		say "$1 (dry run: this would ask for confirmation)"
		return 0
	fi
	[ -r /dev/tty ] || die "confirmation needed but there is no terminal: run again with --yes"
	printf '%s\nType yes to continue: ' "$1" >&2
	read -r answer </dev/tty || answer=
	[ "$answer" = yes ] || die "not confirmed, stopping"
}

# The device-mapper node of a logical volume (does not depend on udev's /dev/VG/LV links).
dm_path() { printf '/dev/mapper/%s-%s' "${1//-/--}" "${2//-/--}"; }

# The disk a partition belongs to ("" when it is not a partition of a disk).
disk_of() {
	local name pk
	name="$(basename -- "$(readlink -f -- "$1")")"
	[ -e "/sys/class/block/$name/partition" ] || return 1
	pk="$(lsblk -ndo PKNAME "/dev/$name" 2>/dev/null | head -n1)"
	[ -n "$pk" ] || return 1
	printf '/dev/%s' "$pk"
}

part_dev() { # disk number -> partition device node
	case "$1" in
	*[0-9]) printf '%sp%s' "$1" "$2" ;;
	*) printf '%s%s' "$1" "$2" ;;
	esac
}

# Sizes in pure bash/awk: the NUC may have the Rust coreutils, whose numfmt/df differ from GNU's.
to_bytes() { # 25G, 500M, 1.5T is not accepted; K M G T with optional iB/B
	local s="${1^^}" n
	s="${s%IB}"
	s="${s%B}"
	[[ "$s" =~ ^([0-9]+)([KMGT]?)$ ]] || return 1
	n="${BASH_REMATCH[1]}"
	case "${BASH_REMATCH[2]}" in
	K) n=$((n * 1024)) ;;
	M) n=$((n * MIB)) ;;
	G) n=$((n * 1024 * MIB)) ;;
	T) n=$((n * 1024 * 1024 * MIB)) ;;
	esac
	echo "$n"
}
human() { awk -v b="$1" 'BEGIN { split("B KiB MiB GiB TiB", u, " "); i = 1; while (b >= 1024 && i < 5) { b /= 1024; i++ } if (i == 1) printf "%d %s", b, u[i]; else printf "%.1f %s", b, u[i] }'; }

lvm_num() { # object field -> number in bytes / plain
	lvs --noheadings --nosuffix --units b -o "$2" "$1" 2>/dev/null | tr -d ' '
}

# LVM against the image only: the filter hides every other device, so the VG name of the source (the same name) cannot clash.
tlvm() { LVM_SYSTEM_DIR="$BIGDIR/lvm" lvm "$@"; }

settle() {
	if command -v udevadm >/dev/null 2>&1; then run udevadm settle --timeout=30 || true; fi
}

syncfs() { # path: flush one file system and fail when a write error is pending
	if [ "$SYNC_F" -eq 1 ]; then sync -f "$1"; else sync; fi
}

# ---- cleanup ----

# Stops the copy job and everything it started: the job runs in its own process group.
kill_copy() {
	local i
	[ -n "$COPY_PID" ] || return 0
	kill -TERM -- "-$COPY_PID" 2>/dev/null || kill -TERM "$COPY_PID" 2>/dev/null || true
	wait "$COPY_PID" 2>/dev/null || true
	for i in $(seq 1 20); do
		kill -0 -- "-$COPY_PID" 2>/dev/null || break
		sleep 0.25
	done
	kill -KILL -- "-$COPY_PID" 2>/dev/null || true
	COPY_PID=''
}

umount_retry() { # target: a busy file system gets 30 s to let go
	local i
	mountpoint -q "$1" 2>/dev/null || return 0
	for i in $(seq 1 30); do
		umount "$1" 2>/dev/null && return 0
		[ "$i" -ne 1 ] || warn "$1 is busy; retrying for up to 30 s"
		sleep 1
	done
	return 1
}

# Unmounts what the file copy mounted (the new root, then the snapshot) and releases the loop device under the new root.
copy_unmount() {
	local rc=0
	sync
	if [ -n "$MNT_DST" ] && ! umount_retry "$MNT_DST"; then
		warn "$MNT_DST is still busy; detaching it lazily (the image is discarded anyway)"
		umount -l "$MNT_DST" 2>/dev/null || rc=1
	fi
	if [ -n "$MNT_SRC" ] && ! umount_retry "$MNT_SRC"; then
		# never lazy: the snapshot must really be closed before it can be removed
		warn "the snapshot mount $MNT_SRC is still busy after 30 s"
		rc=1
	fi
	[ "$rc" -eq 0 ] || return 1
	MNT_DST='' MNT_SRC=''
	if [ -n "$LOOP_DST" ]; then losetup -d "$LOOP_DST" 2>/dev/null || return 1; fi
	LOOP_DST=''
}

detach_nbd_dev() { # device
	local dev="$1" base h name loopdev i
	base="${dev##*/}"
	sync
	# loop devices and mounts that were made on the image's partitions
	while read -r loopdev; do
		[ -n "$loopdev" ] || continue
		umount "$loopdev" 2>/dev/null || true
		losetup -d "$loopdev" 2>/dev/null || true
	done < <(losetup -nO NAME,BACK-FILE 2>/dev/null | awk -v p="/dev/${base}p" 'index($2, p) == 1 { print $1 }')
	# device-mapper devices on the image's partitions (an auto-activated LV): the partitions are ours, so are they
	for h in /sys/class/block/"${base}"p*/holders/*; do
		[ -e "$h" ] || continue
		name="$(cat "/sys/class/block/${h##*/}/dm/name" 2>/dev/null || true)"
		[ -z "$name" ] || dmsetup remove -f "$name" 2>/dev/null || true
	done
	qemu-nbd -d "$dev" >/dev/null 2>&1 || true
	for i in $(seq 1 60); do
		[ -e "/sys/block/$base/pid" ] || return 0
		sleep 0.5
	done
	warn "$dev is still connected; run 'sudo qemu-nbd -d $dev' once nothing uses it"
	return 1
}

devfile_forget() { # pv: take a removed PV out of an LVM devices file, if there is one
	[ -e /etc/lvm/devices/system.devices ] && command -v lvmdevices >/dev/null 2>&1 || return 0
	run lvmdevices --deldev "$1" >/dev/null 2>&1 || true
}

teardown_snapshot() {
	local ok=1
	if [ "$DRY" -eq 1 ]; then
		run lvremove -f "$VG/$SNAP_NAME"
		if [ "$PV_ADDED" -eq 1 ]; then
			run vgreduce "$VG" "$SNAP_PV"
			run pvremove -y "$SNAP_PV"
		fi
		SNAP_CREATED=0 PV_ADDED=0
		return 0
	fi
	if [ "$SNAP_CREATED" -eq 1 ]; then
		if lvs "$VG/$SNAP_NAME" >/dev/null 2>&1; then
			if [ "$(lvs --noheadings -o origin "$VG/$SNAP_NAME" | tr -d ' ')" = "$LV" ]; then
				run lvremove -f "$VG/$SNAP_NAME" >/dev/null || ok=0
			else
				warn "$VG/$SNAP_NAME is not a snapshot of $LV; left alone"
				ok=0
			fi
		fi
		[ "$ok" -eq 0 ] || SNAP_CREATED=0
	fi
	if [ "$PV_ADDED" -eq 1 ] && [ "$ok" -eq 1 ]; then
		if pvs --noheadings -o vg_name "$SNAP_PV" 2>/dev/null | grep -qw -- "$VG"; then
			run vgreduce "$VG" "$SNAP_PV" >/dev/null || ok=0
		fi
		if [ "$ok" -eq 1 ] && pvs "$SNAP_PV" >/dev/null 2>&1; then
			run pvremove -y "$SNAP_PV" >/dev/null || ok=0
		fi
		if [ "$ok" -eq 1 ]; then devfile_forget "$SNAP_PV"; fi
		[ "$ok" -eq 0 ] || PV_ADDED=0
	fi
	if [ "$ok" -eq 0 ]; then
		warn "the temporary snapshot or PV could not be removed. By hand: sudo lvremove -f $VG/$SNAP_NAME; sudo vgreduce $VG $SNAP_PV; sudo pvremove $SNAP_PV (or run this tool again)"
		return 1
	fi
}

restore_lv() {
	[ -n "${LV_DEV:-}" ] || return 0
	if [ "$LV_RO_SET" -eq 1 ]; then
		if [ "$LV_WAS_RO" -eq 0 ]; then blockdev --setrw "$LV_DEV" 2>/dev/null || true; fi
		LV_RO_SET=0
	fi
	if [ "$LV_ACTIVATED" -eq 1 ]; then
		lvchange -an "$VG/$LV" >/dev/null 2>&1 || warn "could not deactivate $VG/$LV again"
		LV_ACTIVATED=0
	fi
}

# /boot and the ESP go back to read-write (outer mount first).
remount_rw() {
	local i t
	for ((i = ${#RO_MOUNTS[@]} - 1; i >= 0; i--)); do
		t="${RO_MOUNTS[$i]}"
		run mount -o remount,rw "$t" || warn "could not remount $t read-write: run 'sudo mount -o remount,rw $t' (apt cannot write there until you do)"
	done
	RO_MOUNTS=()
}

# Loud report when the machine is not back in its original state: the stick inside the VG makes the next reboot unsafe.
state_report() {
	local left='' tagged=''
	[ -n "${VG:-}" ] || return 0
	if lvs "$VG/$SNAP_NAME" >/dev/null 2>&1; then left="$left
    - the snapshot $VG/$SNAP_NAME"; fi
	tagged="$(pvs --noheadings -o pv_name,pv_tags --select "vg_name=$VG" 2>/dev/null | awk -v t="$SNAP_TAG" 'index($2, t) { print $1 }')"
	if [ -n "$tagged" ]; then left="$left
    - the temporary PV $tagged is still part of $VG"; fi
	[ "${#RO_MOUNTS[@]}" -eq 0 ] || left="$left
    - ${RO_MOUNTS[*]} still mounted read-only"
	[ -n "$left" ] || return 0
	{
		echo
		echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
		echo "!!  THIS MACHINE IS NOT BACK IN ITS ORIGINAL STATE. DO NOT REBOOT OR UNPLUG THE STICK YET.          !!"
		echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
		echo "  Left over:$left"
		echo "  Fix: run this tool again with the same arguments (it removes them after asking), or by hand:"
		echo "    sudo lvremove -f $VG/$SNAP_NAME; sudo vgreduce $VG ${SNAP_PV:-<stick>}; sudo pvremove ${SNAP_PV:-<stick>}"
		echo "    sudo mount -o remount,rw /boot; sudo mount -o remount,rw /boot/efi"
		echo "  If something still holds the snapshot mount: sudo umount /run/neo-disk-image.*/src (stop rsync first)."
	} >&2
}

cleanup() {
	local rc=$?
	trap - EXIT INT TERM HUP
	# a closed pipe (the terminal or ssh session is gone) must not kill the clean-up half way
	trap '' PIPE
	set +e
	if [ "$DRY" -eq 0 ]; then
		kill_copy
		copy_unmount
		if [ -n "$MNT" ] && mountpoint -q "$MNT" 2>/dev/null; then umount "$MNT"; fi
		if [ -n "$LOOP" ]; then losetup -d "$LOOP" 2>/dev/null; fi
		LOOP='' MNT=''
		if [ -n "$NBD" ]; then detach_nbd_dev "$NBD" && NBD=''; fi
		if [ -n "${VG:-}" ]; then teardown_snapshot; fi
		restore_lv
		remount_rw
		if [ "$DONE" -ne 1 ] && [ -n "$OUT" ]; then
			rm -f -- "$OUT.partial" "$OUT.build"
		fi
		state_report
	fi
	[ -z "$WORK" ] || rm -rf -- "$WORK"
	[ -z "$BIGDIR" ] || rm -rf -- "$BIGDIR"
	if [ "$rc" -ne 0 ] && [ "$DRY" -eq 0 ]; then
		echo "stopped with status $rc; nothing was published (see the report above if the machine is not back in its original state)" >&2
	fi
	exit "$rc"
}

# ---- arguments ----

parse_args() {
	while [ $# -gt 0 ]; do
		case "$1" in
		--out) OUT="${2:?--out needs a file}"; shift 2 ;;
		--mode) MODE="${2:?--mode needs live or cold}"; shift 2 ;;
		--snap-pv) SNAP_PV="${2:?--snap-pv needs a device}"; shift 2 ;;
		--snap-size) SNAP_SIZE="${2:?--snap-size needs a size}"; shift 2 ;;
		--src-disk) SRC_DISK="${2:?--src-disk needs a device}"; shift 2 ;;
		--lv) LV_ARG="${2:?--lv needs VG/LV}"; shift 2 ;;
		--rate-limit) RATE="${2:?--rate-limit needs a rate}"; shift 2 ;;
		--wipe-snap-pv) WIPE_SNAP_PV=1; shift ;;
		--fix-netplan) FIX_NETPLAN=1; shift ;;
		--compress) COMPRESS=1; shift ;;
		--block-copy) BLOCK_COPY=1; shift ;;
		--use-tar) USE_TAR=1; shift ;;
		--skip-fsck) SKIP_FSCK=1; shift ;;
		--yes | -y) YES=1; shift ;;
		--dry-run) DRY=1; shift ;;
		-h | --help) usage; exit 0 ;;
		*) usage >&2; die "unknown argument: $1" ;;
		esac
	done
	[ -n "$OUT" ] || { usage >&2; die "--out is required"; }
	case "$MODE" in auto | live | cold) ;; *) die "--mode must be live or cold" ;; esac
	SNAP_BYTES="$(to_bytes "$SNAP_SIZE")" || die "--snap-size $SNAP_SIZE is not a size (examples: 25G, 500M)"
	if [ -n "$RATE" ] && [ "$BLOCK_COPY" -eq 1 ]; then
		command -v pv >/dev/null 2>&1 || die "--rate-limit with --block-copy needs pv (apt install pv)"
	fi
}

preflight_tools() {
	local c missing=()
	[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
	for c in lvm lvs vgs pvs dmsetup sfdisk qemu-img qemu-nbd sha256sum lsblk findmnt mountpoint blockdev dd wipefs blkid e2fsck dumpe2fs tune2fs mke2fs losetup flock df tar modprobe pgrep awk; do
		command -v "$c" >/dev/null 2>&1 || missing+=("$c")
	done
	if [ "${#missing[@]}" -gt 0 ]; then
		die "missing commands: ${missing[*]}. On Debian/Ubuntu: sudo apt install lvm2 qemu-utils fdisk e2fsprogs dosfstools util-linux kmod procps coreutils tar rsync (and pv for a progress bar)"
	fi
	if [ "$BLOCK_COPY" -eq 0 ]; then
		for c in fallocate mkswap; do
			command -v "$c" >/dev/null 2>&1 || die "missing command: $c (util-linux); needed to recreate swap files"
		done
	fi
	# the real rsync 3.x is used for the file copy and for the content check of the finished image
	RSYNC_OK=0
	if command -v rsync >/dev/null 2>&1; then
		# into a variable first: "cmd | grep -q" under pipefail fails when grep closes the pipe early
		c="$(rsync --version 2>&1 || true)"
		c="${c%%$'\n'*}"
		if [[ "$c" =~ rsync[[:space:]]+version[[:space:]]+[3-9]\. ]]; then
			RSYNC_OK=1
		else
			RSYNC_WHY="this rsync ($c) is not rsync 3.x from the Samba project, whose -A -X -S flags the tool relies on"
		fi
	else
		RSYNC_WHY="rsync is not installed (sudo apt install rsync)"
	fi
	if [ "$BLOCK_COPY" -eq 0 ] && [ "$USE_TAR" -eq 0 ] && [ "$RSYNC_OK" -eq 0 ]; then
		warn "$RSYNC_WHY: the files are copied with tar instead"
		USE_TAR=1
	fi
	if [ "$BLOCK_COPY" -eq 0 ] && [ "$USE_TAR" -eq 1 ]; then
		c="$(tar --version 2>&1 || true)"
		[[ "$c" == *"GNU tar"* ]] || die "the file copy with tar needs GNU tar (--xattrs --acls --sparse)"
	fi
	command -v fsck.vfat >/dev/null 2>&1 || warn "fsck.vfat is not installed (sudo apt install dosfstools): the copy of the ESP is only checked by its hash"
	exec 9>/run/neo-disk-image.lock
	flock -n 9 || die "another neo-disk-image run is active (lock /run/neo-disk-image.lock)"
}

# Ubuntu 25.10 and later may ship the Rust "uutils" coreutils. The few coreutils features the tool relies on are tried once here on
# tiny files instead of being assumed.
selftest_tools() {
	local d="$WORK/selftest"
	mkdir -p "$d"
	head -c "$MIB" /dev/zero >"$d/z"
	head -c "$MIB" /dev/urandom >"$d/r"
	cat "$d/z" "$d/r" "$d/z" >"$d/in"
	dd if="$d/in" of="$d/out" bs=1M conv=sparse,fsync status=none 2>/dev/null && cmp -s "$d/in" "$d/out" ||
		die "this system's dd ($(dd --version 2>&1 | head -n1)) cannot do 'bs=1M conv=sparse,fsync status=none' correctly; install GNU coreutils (Ubuntu: coreutils-from-gnu) and run again"
	cat "$d/z" "$d/z" "$d/z" >"$d/out2"
	dd if="$d/r" of="$d/out2" bs=1M seek=1 conv=sparse,fsync,notrunc status=none 2>/dev/null &&
		dd if="$d/out2" bs=1M skip=1 count=1 status=none 2>/dev/null | cmp -s - "$d/r" ||
		die "this system's dd does not honour 'seek=' in blocks together with conv=sparse; install GNU coreutils (coreutils-from-gnu)"
	# the same through a pipe, as the tool uses it with pv
	# shellcheck disable=SC2002
	cat "$d/in" | dd of="$d/out3" bs=1M conv=sparse,fsync status=none 2>/dev/null && cmp -s "$d/in" "$d/out3" ||
		die "this system's dd cannot write a pipe's data with 'conv=sparse,fsync' correctly; install GNU coreutils (coreutils-from-gnu)"
	df -Pk "$d" | awk 'NR == 2 && $4 ~ /^[0-9]+$/ { ok = 1 } END { exit !ok }' || die "this system's df -Pk does not give POSIX output"
	[ "$(stat -c %s "$d/r" 2>/dev/null)" = "$MIB" ] || die "this system's stat -c does not work as GNU's does"
	if sync -f "$d" 2>/dev/null; then SYNC_F=1; fi
	rm -rf -- "$d"
}

# /run is a small tmpfs mounted nodev,nosuid,noexec on Ubuntu: nothing under it can hold a device node (the private LVM config
# needs mapper/control in its own dev directory), and outputs of unknown size (rsync's list of differences) do not belong in
# RAM. WORK there only holds mount points and tiny files; BIGDIR (mode 0700) is on a real disk file system without nodev.
make_bigdir() {
	local d opts
	for d in /var/tmp /root /var/lib /; do
		[ -d "$d" ] && [ -w "$d" ] || continue
		opts="$(findmnt -T "$d" -no OPTIONS 2>/dev/null || true)"
		case ",$opts," in *,nodev,* | *,noexec,*) continue ;; esac
		BIGDIR="$(mktemp -d "$d/neo-disk-image.XXXXXX")" && return 0
	done
	BIGDIR=''
	die "no directory without nodev/noexec found for the private LVM configuration (tried /var/tmp /root /var/lib /)"
}

load_module() { # name [parameter...]: the modules are not loaded on a stock Ubuntu until something needs them
	local m="$1"
	shift
	[ ! -d "/sys/module/$m" ] || return 0
	run modprobe "$m" "$@" || die "cannot load the kernel module $m (sudo modprobe $m $*): is it installed for this kernel? (Ubuntu: the linux-modules-extra package of the running kernel)"
	[ "$DRY" -eq 1 ] || MODULES_LOADED+=("$m")
}

# ---- source detection ----

resolve_lv() { # arg -> sets VG, LV; status 1 when arg is not a logical volume
	local line
	line="$(lvs --noheadings --separator / -o vg_name,lv_name "$1" 2>/dev/null | tr -d ' ')" || return 1
	[ -n "$line" ] || return 1
	VG="${line%%/*}"
	LV="${line#*/}"
}

find_lv_on_disk() { # disk -> sets VG, LV when the disk has exactly one VG; status 1 when it has no PV
	local pv vg found=() lvl=()
	while read -r pv vg; do
		[ -n "$vg" ] || continue
		[ "$(disk_of "$pv" 2>/dev/null || true)" = "$1" ] || continue
		found+=("$vg")
	done < <(pvs --noheadings -o pv_name,vg_name 2>/dev/null)
	[ "${#found[@]}" -gt 0 ] || return 1
	VG="$(printf '%s\n' "${found[@]}" | sort -u)"
	[ "$(printf '%s\n' "$VG" | wc -l)" -eq 1 ] || die "$1 holds several volume groups ($(printf '%s ' "$VG")): pick one with --lv VG/LV"
	mapfile -t lvl < <(lvs --noheadings -o lv_name "$VG" | tr -d ' ')
	[ "${#lvl[@]}" -eq 1 ] || die "volume group $VG has several logical volumes (${lvl[*]}): pick the root one with --lv $VG/<name>"
	LV="${lvl[0]}"
}

detect_source() {
	local rootsrc
	PLAIN=0
	VG='' LV=''
	if [ -n "$LV_ARG" ]; then
		resolve_lv "$LV_ARG" || die "--lv $LV_ARG is not a logical volume"
	elif [ "$MODE" != live ] && [ -n "$SRC_DISK" ]; then
		find_lv_on_disk "$SRC_DISK" || PLAIN=1
	else
		rootsrc="$(findmnt -rno SOURCE / || true)"
		if ! resolve_lv "$rootsrc"; then
			if [ "$MODE" = cold ]; then
				die "cold mode needs --src-disk /dev/sdX (or --lv VG/LV): the running system's root ($rootsrc) is not what is to be copied"
			fi
			die "the root file system ($rootsrc) is not on an LVM logical volume. A mounted file system cannot be copied consistently without an LVM snapshot, so live mode is not possible here. Boot a live USB (nothing of the disk mounted) and run: $0 --mode cold --src-disk /dev/sdX --out ..."
		fi
	fi

	if [ "$PLAIN" -eq 1 ]; then
		[ -n "$SRC_DISK" ] || die "internal: plain mode without a disk"
		[ "$MODE" != live ] || die "$SRC_DISK has no LVM: only cold mode works (boot a live USB)"
		MODE=cold
		if lsblk -nro MOUNTPOINTS "$SRC_DISK" | grep -q '[^[:space:]]'; then
			die "something on $SRC_DISK is mounted: cold mode needs the disk unused (boot a live USB)"
		fi
		return 0
	fi

	LV_DEV="$(dm_path "$VG" "$LV")"
	# the disk(s) of the VG, without the temporary PV of an earlier run
	local pv tags disks=()
	while read -r pv tags; do
		case ",${tags:-}," in *",$SNAP_TAG,"*) continue ;; esac
		disk_of "$pv" >/dev/null 2>&1 || die "$pv (a PV of $VG) is not a partition of a plain disk: LUKS, RAID and whole-disk PVs are not supported"
		disks+=("$(disk_of "$pv")")
		PV_PART="$pv"
	done < <(pvs --noheadings -o pv_name,pv_tags --select "vg_name=$VG")
	[ "${#disks[@]}" -gt 0 ] || die "volume group $VG has no physical volume"
	[ "$(printf '%s\n' "${disks[@]}" | sort -u | wc -l)" -eq 1 ] || die "volume group $VG spans several disks (${disks[*]}): not supported"
	[ "${#disks[@]}" -eq 1 ] || die "volume group $VG has several PVs: not supported"
	if [ -n "$SRC_DISK" ] && [ "$(readlink -f "$SRC_DISK")" != "${disks[0]}" ]; then
		die "--src-disk $SRC_DISK does not hold $VG (its PV is on ${disks[0]})"
	fi
	SRC_DISK="${disks[0]}"
	PV_NUM="$(cat "/sys/class/block/$(basename -- "$(readlink -f "$PV_PART")")/partition")"

	local others
	others="$(lvs --noheadings -o lv_name "$VG" | tr -d ' ' | grep -vx -e "$LV" -e "$SNAP_NAME" || true)"
	if [ -n "$others" ]; then
		warn "$VG has other logical volumes ($(echo "$others" | tr '\n' ' ')): they are NOT copied, and /etc/fstab entries for them will find nothing in the image"
	fi

	# LV facts (the LV is active in live mode; cold activates it below)
	if [ ! -b "$LV_DEV" ]; then
		[ "$MODE" != live ] || die "$VG/$LV is not active but --mode live was given"
	fi
	if findmnt -rn -S "$LV_DEV" >/dev/null 2>&1; then
		case "$MODE" in
		auto) MODE=live ;;
		cold) die "$VG/$LV is mounted: cold mode needs it unmounted. Boot a live USB, or use --mode live" ;;
		esac
	else
		case "$MODE" in
		auto) MODE=cold ;;
		live) warn "$VG/$LV is not mounted: a snapshot is not needed, switching to cold mode"; MODE=cold ;;
		esac
	fi
}

# Everything that needs the LV to be there (cold mode activates it first).
read_lv_facts() {
	if [ ! -b "$LV_DEV" ]; then
		say "activating $VG/$LV (read-only use)"
		run lvchange -ay "$VG/$LV"
		[ "$DRY" -eq 1 ] || LV_ACTIVATED=1
	fi
	if [ "$MODE" = cold ] && [ -b "$LV_DEV" ]; then
		LV_WAS_RO="$(blockdev --getro "$LV_DEV")"
		run blockdev --setro "$LV_DEV"
		[ "$DRY" -eq 1 ] || LV_RO_SET=1
	fi
	[ -b "$LV_DEV" ] || [ "$DRY" -eq 1 ] || die "$LV_DEV does not exist"
	LV_BYTES="$(lvm_num "$VG/$LV" lv_size)"
	EXT_BYTES="$(vgs --noheadings --nosuffix --units b -o vg_extent_size "$VG" | tr -d ' ')"
	LV_EXTENTS=$((LV_BYTES / EXT_BYTES))
	FSTYPE="$(blkid -s TYPE -o value "$LV_DEV" 2>/dev/null || true)"
	USED_BYTES="$LV_BYTES"
	case "$FSTYPE" in
	ext2 | ext3 | ext4)
		local bs bc fb
		bs="$(dumpe2fs -h "$LV_DEV" 2>/dev/null | awk -F: '/^Block size:/ { gsub(/ /, "", $2); print $2 }')"
		bc="$(dumpe2fs -h "$LV_DEV" 2>/dev/null | awk -F: '/^Block count:/ { gsub(/ /, "", $2); print $2 }')"
		fb="$(dumpe2fs -h "$LV_DEV" 2>/dev/null | awk -F: '/^Free blocks:/ { gsub(/ /, "", $2); print $2 }')"
		[ -z "$bs" ] || [ -z "$bc" ] || [ -z "$fb" ] || USED_BYTES=$(((bc - fb) * bs))
		;;
	*) warn "the root file system is '${FSTYPE:-unknown}', not ext4: the space needed is estimated as the whole LV, and the copy is not checked" ;;
	esac
	SRC_VG_UUID="$(vgs --noheadings -o vg_uuid "$VG" | tr -d ' -')"
	SRC_LV_UUID="$(lvs --noheadings -o lv_uuid "$VG/$LV" | tr -d ' -')"
	COPY_KIND='file'
	if [ "$BLOCK_COPY" -eq 1 ]; then
		COPY_KIND=block
	elif [ "$FSTYPE" != ext4 ] && [ -b "$LV_DEV" ]; then
		warn "the root file system is '${FSTYPE:-unknown}': a file copy needs ext4, so the LV is copied block by block"
		COPY_KIND=block
	fi
	if [ "$COPY_KIND" = file ] && [ -b "$LV_DEV" ]; then read_fs_params; fi
}

# The ext4 parameters of the source that the new file system gets too.
read_fs_params() {
	local tl feat f keep=()
	tl="$(tune2fs -l "$LV_DEV" 2>/dev/null)" || die "tune2fs cannot read $LV_DEV"
	FS_UUID="$(sed -n 's/^Filesystem UUID: *//p' <<<"$tl")"
	FS_LABEL="$(sed -n 's/^Filesystem volume name: *//p' <<<"$tl")"
	[ "$FS_LABEL" != '<none>' ] || FS_LABEL=''
	FS_BS="$(sed -n 's/^Block size: *//p' <<<"$tl")"
	FS_ISIZE="$(sed -n 's/^Inode size: *//p' <<<"$tl")"
	FS_INODES="$(sed -n 's/^Inode count: *//p' <<<"$tl")"
	FS_RESV="$(awk -F: '/^Reserved block count:/ { r = $2 + 0 } /^Block count:/ { b = $2 + 0 } END { if (b > 0) printf "%.2f", r * 100 / b; else print 5 }' <<<"$tl")"
	feat="$(sed -n 's/^Filesystem features: *//p' <<<"$tl")"
	# only features mke2fs can set; needs_recovery and the like are states, not features
	for f in $feat; do
		case "$f" in
		has_journal | ext_attr | resize_inode | dir_index | filetype | extent | 64bit | flex_bg | sparse_super | sparse_super2 | large_file | huge_file | dir_nlink | extra_isize | metadata_csum | metadata_csum_seed | uninit_bg | project | quota | encrypt | casefold | verity | ea_inode | large_dir | fast_commit | orphan_file | stable_inodes | meta_bg | mmp | bigalloc | inline_data)
			keep+=("$f") ;;
		esac
	done
	FS_FEATURES="$(
		IFS=,
		echo "${keep[*]}"
	)"
	FS_NEEDS_RECOVERY=0
	case " $feat " in *" needs_recovery "*) FS_NEEDS_RECOVERY=1 ;; esac
	[ -n "$FS_UUID" ] && [ -n "$FS_BS" ] && [ -n "$FS_INODES" ] && [ -n "$FS_ISIZE" ] || die "could not read the ext4 parameters of $LV_DEV"
	if [ "$MODE" = cold ] && [ "$FS_NEEDS_RECOVERY" -eq 1 ]; then
		die "the file system on $VG/$LV was not shut down cleanly (its journal has not been replayed), and in cold mode the LV is read-only, so it cannot be read file by file. Either boot the NUC once, shut it down properly and run again; or repair it first (sudo e2fsck -f $LV_DEV from this live USB: that changes the source); or use --block-copy."
	fi
}

# ---- partition table ----

parse_dump() {
	local dump line dev rest num start size ss
	ss="$(blockdev --getss "$SRC_DISK")"
	[ "$ss" -eq 512 ] || die "$SRC_DISK has $ss-byte sectors; only 512-byte sectors are supported"
	dump="$(sfdisk --dump "$SRC_DISK")" || die "cannot read the partition table of $SRC_DISK"
	grep -q '^label: gpt' <<<"$dump" || die "$SRC_DISK does not have a GPT partition table (only GPT/UEFI is supported)"
	DUMP_HEAD="$(grep -E '^(label|label-id|unit|first-lba):' <<<"$dump")"
	P_NUM=() P_START=() P_SIZE=() P_REST=()
	while IFS= read -r line; do
		[[ "$line" =~ ^(/dev/[^[:space:]]+)[[:space:]]*:[[:space:]]*(.*)$ ]] || continue
		dev="${BASH_REMATCH[1]}"
		rest="${BASH_REMATCH[2]}"
		[[ "$dev" =~ ([0-9]+)$ ]] || continue
		num="${BASH_REMATCH[1]}"
		[[ "$rest" =~ start=[[:space:]]*([0-9]+) ]] || die "cannot read start= of $dev"
		start="${BASH_REMATCH[1]}"
		[[ "$rest" =~ size=[[:space:]]*([0-9]+) ]] || die "cannot read size= of $dev"
		size="${BASH_REMATCH[1]}"
		P_NUM+=("$num") P_START+=("$start") P_SIZE+=("$size") P_REST+=("$rest")
	done <<<"$dump"
	[ "${#P_NUM[@]}" -gt 0 ] || die "$SRC_DISK has no partitions"
	local i
	for i in "${!P_NUM[@]}"; do
		[ "${P_NUM[$i]}" -eq $((i + 1)) ] || die "the partition numbers of $SRC_DISK are not 1..n without gaps; not supported"
	done
	PV_IDX=-1
	if [ "$PLAIN" -eq 0 ]; then
		for i in "${!P_NUM[@]}"; do
			[ "${P_NUM[$i]}" -ne "$PV_NUM" ] || PV_IDX="$i"
		done
		[ "$PV_IDX" -ge 0 ] || die "partition $PV_NUM of the PV is not in the partition table"
		for i in "${!P_NUM[@]}"; do
			if [ "${P_START[$i]}" -gt "${P_START[$PV_IDX]}" ]; then
				die "partition ${P_NUM[$i]} lies after the LVM partition ($PV_PART): not supported (the LVM partition must be the last one)"
			fi
		done
		NEW_P_BYTES=$(((LV_BYTES + 16 * MIB + MIB - 1) / MIB * MIB))
		NEW_P_SECT=$((NEW_P_BYTES / 512))
		DISK_BYTES=$(((P_START[PV_IDX] + NEW_P_SECT) * 512 + MIB))
	else
		DISK_BYTES="$(blockdev --getsize64 "$SRC_DISK")"
	fi
	OTHER_BYTES=0
	for i in "${!P_NUM[@]}"; do
		[ "$i" -eq "$PV_IDX" ] || OTHER_BYTES=$((OTHER_BYTES + P_SIZE[i] * 512))
	done
	if [ "$PLAIN" -eq 1 ]; then USED_BYTES=0; fi
}

write_new_dump() { # file
	local i rest
	{
		echo "$DUMP_HEAD"
		echo "sector-size: 512"
		echo
		for i in "${!P_NUM[@]}"; do
			rest="${P_REST[$i]}"
			if [ "$i" -eq "$PV_IDX" ]; then
				rest="$(sed -E "s/size=[[:space:]]*[0-9]+/size=$NEW_P_SECT/" <<<"$rest")"
			fi
			echo "$rest"
		done
	} >"$1"
}

# ---- output location ----

check_out_path() {
	local dir base src fstype opts anc mode
	dir="$(dirname -- "$OUT")"
	base="$(basename -- "$OUT")"
	[ -d "$dir" ] || die "the output directory $dir does not exist. Mount the NAS first, for example: sudo mkdir -p /mnt/nas && sudo mount -t nfs -o vers=3,proto=tcp,nolock <nas-address>:/<export> /mnt/nas"
	dir="$(cd -- "$dir" && pwd -P)"
	OUT="$dir/$base"
	OUTDIR="$dir"
	[ -w "$dir" ] || die "$dir is not writable"
	[ ! -e "$OUT" ] || die "$OUT already exists; remove it or choose another name"
	read -r src fstype opts < <(findmnt -T "$dir" -no SOURCE,FSTYPE,OPTIONS) || true
	if [[ "${src:-}" == /dev/* ]]; then
		anc="$(lsblk -nsrpo NAME "$src" 2>/dev/null || true)"
		if grep -qxF -e "${SRC_DISK}" <<<"$anc" || { [ "$PLAIN" -eq 0 ] && grep -qxF -e "$LV_DEV" -e "$(readlink -f "$LV_DEV")" <<<"$anc"; }; then
			die "$OUT is on the disk that is being copied ($src). Write to a NAS share or another disk: sudo mount -t nfs -o vers=3,proto=tcp,nolock <nas-address>:/<export> /mnt/nas"
		fi
		if [ -n "$SNAP_PV" ] && grep -qxF -e "$(readlink -f "$SNAP_PV")" <<<"$anc"; then
			die "$OUT is on the snapshot PV $SNAP_PV"
		fi
	fi
	say "output: $OUT (file system ${fstype:-?} on ${src:-?})"
	case "${fstype:-}" in
	nfs | nfs4)
		case ",${opts:-}," in *,nolock,* | *,local_lock=all,*) ;; *) warn "the NFS mount has no 'nolock': qemu takes file locks and a v3 NAS without lockd hangs or fails; mount with -o vers=3,proto=tcp,nolock" ;; esac
		case ",${opts:-}," in *,soft,*) warn "the NFS mount is 'soft': a NAS timeout would silently lose writes of the image; mount without 'soft' (the default is 'hard')" ;; esac
		;;
	tmpfs | overlay | ramfs) warn "$dir is on $fstype: the image would not survive a reboot (and may not fit)" ;;
	esac
	# The files are written 0600 (umask 077). The directory is not ours to change.
	mode="$(stat -c %a "$dir" 2>/dev/null || echo 700)"
	if [ $((8#$mode & 8#077)) -ne 0 ]; then
		warn "$dir has mode $mode: other users can enter it. The image holds the machine's secrets (/etc/shadow, SSH keys, credentials); it is written 0600, but on an export without root squash other clients' root can still read it. Consider: chmod 700 $dir"
	fi
}

check_space() {
	local avail need
	avail=$(($(df -Pk "$OUTDIR" | awk 'NR == 2 { print $4 }') * 1024))
	need=$((USED_BYTES + OTHER_BYTES + USED_BYTES / 50 + 1024 * MIB))
	say "space: image needs about $(human "$need") (used part of the root file system + other partitions), $(human "$avail") free in $OUTDIR"
	[ "$avail" -ge "$need" ] || die "not enough free space in $OUTDIR: need about $(human "$need"), have $(human "$avail")"
	if [ "$COMPRESS" -eq 1 ] && [ "$avail" -lt $((need * 2)) ]; then
		warn "--compress writes a second file while the first one exists: it may run out of space ($(human $((need * 2))) would be safe)"
	fi
}

# ---- earlier crashed runs ----

recover_stale() {
	local did=0 snap_planned=0 pvn tags used base pid cmd mp d pids
	# a file copy of an earlier run that still runs (the tool was killed hard; the job has its own process group)
	pids="$(pgrep -f '/run/neo-disk-image\.[A-Za-z0-9]+/(src|dst)' | tr '\n' ' ' || true)"
	if [ -n "${pids// /}" ]; then
		confirm "The file copy of an earlier run is still running (process ids: $pids). Stop it?"
		if [ "$DRY" -eq 1 ]; then printf '+ kill %s\n' "$pids" >&2; else
			# shellcheck disable=SC2086
			kill $pids 2>/dev/null || true
			sleep 2
		fi
		did=1
	fi
	# a snapshot of an earlier run that is still mounted by its file copy
	if [ "$PLAIN" -eq 0 ]; then
		while read -r mp; do
			[ -n "$mp" ] || continue
			case "$mp" in /run/neo-disk-image.*) ;; *) die "the old snapshot $VG/$SNAP_NAME is mounted at $mp; unmount it yourself" ;; esac
			confirm "The snapshot $VG/$SNAP_NAME is still mounted at $mp by an earlier run. Unmount it?"
			run umount "$mp"
			did=1
		done < <(findmnt -rno TARGET -S "$(dm_path "$VG" "$SNAP_NAME")" 2>/dev/null || true)
	fi
	# a snapshot of an earlier run
	if [ "$PLAIN" -eq 0 ] && lvs "$VG/$SNAP_NAME" >/dev/null 2>&1; then
		if [ "$(lvs --noheadings -o origin "$VG/$SNAP_NAME" | tr -d ' ')" = "$LV" ]; then
			confirm "A snapshot $VG/$SNAP_NAME is left over from an earlier run (it only holds changes to $LV, nothing else). Remove it?"
			run lvremove -f "$VG/$SNAP_NAME"
			snap_planned=1
			did=1
		else
			die "$VG/$SNAP_NAME exists but is not a snapshot of $LV; remove or rename it yourself"
		fi
	fi
	# a temporary PV of an earlier run, recognised by its tag
	if [ "$PLAIN" -eq 0 ]; then
		while read -r pvn tags; do
			case ",${tags:-}," in *",$SNAP_TAG,"*) ;; *) continue ;; esac
			used="$(pvs --noheadings --nosuffix --units b -o pv_used "$pvn" | tr -d ' ')"
			# in a dry run the old snapshot is still there (its removal is only printed): its extents are the ones on the PV
			[ "${used:-0}" = 0 ] || { [ "$DRY" -eq 1 ] && [ "$snap_planned" -eq 1 ]; } || die "$pvn is tagged as the temporary PV of this tool but still holds extents of a logical volume; look at 'sudo lvs -a -o+devices $VG'"
			confirm "$pvn is left over in $VG as the temporary snapshot PV of an earlier run (tag $SNAP_TAG, no data on it). Remove it from the VG and wipe its PV label?"
			run vgreduce "$VG" "$pvn"
			run pvremove -y "$pvn"
			devfile_forget "$pvn"
			did=1
		done < <(pvs --noheadings -o pv_name,pv_tags --select "vg_name=$VG")
	fi
	# a qemu-nbd of an earlier run that still has the unfinished image
	for pid in /sys/block/nbd*/pid; do
		[ -e "$pid" ] || continue
		base="$(basename -- "$(dirname -- "$pid")")"
		cmd="$(tr '\0' ' ' <"/proc/$(cat "$pid")/cmdline" 2>/dev/null || true)"
		case "$cmd" in
		*"$OUT.partial"* | *"$OUT.build"*)
			confirm "/dev/$base is still connected to the unfinished image of an earlier run. Disconnect it?"
			if [ "$DRY" -eq 1 ]; then printf '+ qemu-nbd -d /dev/%s\n' "$base" >&2; else detach_nbd_dev "/dev/$base" || die "could not disconnect /dev/$base"; fi
			did=1
			;;
		esac
	done
	if [ -e "$OUT.partial" ] || [ -e "$OUT.build" ]; then
		say "removing the unfinished files of an earlier run"
		run rm -f -- "$OUT.partial" "$OUT.build"
		did=1
	fi
	# work directories of earlier runs (nothing is mounted in them any more at this point)
	for d in /run/neo-disk-image.* /var/tmp/neo-disk-image.* /root/neo-disk-image.* /var/lib/neo-disk-image.*; do
		[ -d "$d" ] && [ "$d" != "$WORK" ] && [ "$d" != "$BIGDIR" ] || continue
		if [ -n "$(findmnt -rn | grep -- "^$d/" || true)" ]; then
			warn "$d still has something mounted; left alone"
			continue
		fi
		run rm -rf -- "$d"
	done
	[ "$did" -eq 0 ] || say "leftovers of an earlier run cleaned up"
}

# ---- snapshot PV ----

validate_snap_pv() {
	local dev kids info k pvvg pvtags stale=0 sz
	dev="$(readlink -f -- "$SNAP_PV")"
	[ -b "$dev" ] || die "--snap-pv $SNAP_PV is not a block device"
	SNAP_PV="$dev"
	# Only a real disk: a loop/nbd/device-mapper/RAM device may be backed by the source, by the image or by a file on the
	# output share. (The tests have no second disk and set NEO_DISK_IMAGE_ALLOW_LOOP=1 to use a loop device.)
	case "${dev##*/}" in
	loop* | nbd* | dm-* | ram* | zram*)
		[ "${NEO_DISK_IMAGE_ALLOW_LOOP:-}" = 1 ] || die "--snap-pv $dev is a loop, nbd, device-mapper or RAM device, not a physical disk: its data could live on the disk being copied or on the output location. Use a spare disk or USB stick."
		;;
	esac
	[ "$dev" != "$SRC_DISK" ] || die "--snap-pv is the source disk itself"
	if lsblk -nsrpo NAME "$dev" | grep -qxF "$SRC_DISK"; then die "--snap-pv $dev is part of the source disk $SRC_DISK"; fi
	read -r pvvg pvtags < <(pvs --noheadings -o vg_name,pv_tags "$dev" 2>/dev/null) || true
	if [ -n "${pvvg:-}" ]; then
		# in a dry run after a crash the left-over PV of this tool is only printed as removed, not removed
		if [ "$DRY" -eq 1 ] && [ "$pvvg" = "$VG" ] && [[ ",${pvtags:-}," == *",$SNAP_TAG,"* ]]; then
			plan_note "# $dev is the left-over temporary PV of an earlier run; it is removed first (see above), so its mounts, holders and labels are not checked now"
			stale=1
		else
			die "$dev is already a PV of a volume group; use a disk that is not part of any LVM setup"
		fi
	fi
	if [ "$stale" -eq 0 ]; then validate_snap_pv_free "$dev"; fi
	sz="$(blockdev --getsize64 "$dev")"
	[ "$sz" -ge $((SNAP_BYTES + 16 * MIB)) ] || die "$dev has only $(human "$sz"); --snap-size $SNAP_SIZE needs more (use a bigger disk or a smaller --snap-size)"
	SNAP_PV_INFO="$(lsblk -dno NAME,SIZE,MODEL,SERIAL,TRAN "$dev" | sed 's/  */ /g')"
}

# The stick must not be mounted, held by another device, or carry anything without --wipe-snap-pv.
validate_snap_pv_free() { # device
	local dev="$1" kids info k
	if lsblk -nro MOUNTPOINTS "$dev" | grep -q '[^[:space:]]'; then die "$dev (or a partition of it) is mounted"; fi
	if [ -n "$(ls -A "/sys/class/block/$(basename -- "$dev")/holders" 2>/dev/null)" ]; then die "$dev is in use by another device (RAID, LVM, crypt)"; fi
	kids="$(lsblk -nrpo NAME "$dev" | grep -vxF "$dev" || true)"
	for k in $kids; do
		if [ -n "$(ls -A "/sys/class/block/$(basename -- "$k")/holders" 2>/dev/null)" ]; then
			die "$k (a partition of $dev) is in use by device-mapper ($(ls "/sys/class/block/$(basename -- "$k")/holders" | tr '\n' ' ')): another system's LVM or encryption on that stick; take it down first (lvm vgchange -an / cryptsetup close)"
		fi
	done
	if [ -n "$kids" ] || blkid -p "$dev" >/dev/null 2>&1; then
		if [ "$WIPE_SNAP_PV" -eq 0 ]; then
			info="$(wipefs -n "$dev" 2>/dev/null | head -n6 || true)"
			die "$dev has a partition table or file system on it:
$info
${kids:+partitions: $(echo "$kids" | tr '\n' ' ')
}Its content would be destroyed. If that is what you want (a spare stick), run again with --wipe-snap-pv."
		fi
		SNAP_PV_DIRTY=1
	fi
}

plan_snapshot() {
	local free
	SNAP_PV_DIRTY=0 SNAP_PV_INFO=''
	[ "$MODE" = live ] || return 0
	free="$(vgs --noheadings --nosuffix --units b -o vg_free "$VG" | tr -d ' ')"
	if [ -n "$SNAP_PV" ]; then
		validate_snap_pv
	elif [ "$free" -ge "$SNAP_BYTES" ]; then
		say "snapshot space: the volume group has $(human "$free") free, no temporary PV needed"
	else
		die "the volume group $VG has only $(human "$free") unallocated space and the snapshot needs $SNAP_SIZE for its copy-on-write data. The copy-on-write space cannot go into the root LV itself. Plug in a spare disk or USB stick of at least $SNAP_SIZE and pass it as --snap-pv /dev/sdX (it is added to $VG for the duration of the run and removed again), or boot a live USB and use --mode cold."
	fi
}

# ---- summary ----

show_plan() {
	local i
	echo
	echo "Plan"
	echo "  mode:            $MODE$([ "$MODE" = live ] && echo " (LVM snapshot, crash-consistent like a power cut)")"
	echo "  source disk:     $SRC_DISK ($(lsblk -dno MODEL,SIZE "$SRC_DISK" | sed 's/  */ /g'))"
	if [ "$PLAIN" -eq 0 ]; then
		echo "  root LV:         $VG/$LV, $(human "$LV_BYTES"), ${FSTYPE:-?}, about $(human "$USED_BYTES") used; copied $([ "$COPY_KIND" = file ] && echo "file by file (only the used data; swap files are recreated, not copied)" || echo "block by block (all of it)")"
		echo "  new image disk:  $(human "$DISK_BYTES") virtual (sparse); LVM partition ${PV_NUM} gets a new PV/VG '$VG', LV '$LV'"
	else
		echo "  no LVM on the disk: every partition is copied as it is"
	fi
	for i in "${!P_NUM[@]}"; do
		if [ "$i" -eq "$PV_IDX" ]; then
			echo "    partition ${P_NUM[$i]}: LVM -> rebuilt, root LV copied"
		else
			echo "    partition ${P_NUM[$i]}: $(human $((P_SIZE[i] * 512))) copied raw (a mounted one is remounted read-only for the copy)"
		fi
	done
	if [ "$MODE" = live ]; then
		if [ -n "$SNAP_PV" ]; then
			echo "  temporary PV:    $SNAP_PV ($SNAP_PV_INFO) joins $VG for the run; snapshot $SNAP_SIZE on it"
			[ "$SNAP_PV_DIRTY" -eq 0 ] || echo "                   its current partitions / file system WILL BE WIPED"
		else
			echo "  snapshot:        $SNAP_SIZE inside the free space of $VG"
		fi
	fi
	[ "$FIX_NETPLAN" -eq 0 ] || echo "  netplan:         the copy's netplan files are replaced by DHCP on any NIC"
	echo "  output:          $OUT$([ "$COMPRESS" -eq 1 ] && echo " (compressed in a second pass)"), files readable by root only"
	echo
}

# ---- the work ----

# /boot and the ESP are copied raw: while they are mounted read-write that copy would not be a point in time.
remount_sources_ro() {
	local i dev t opts targets=() sorted=()
	for i in "${!P_NUM[@]}"; do
		[ "$i" -ne "$PV_IDX" ] || continue
		dev="$(part_dev "$SRC_DISK" "${P_NUM[$i]}")"
		while read -r t; do
			if [ -n "$t" ]; then targets+=("$t"); fi
		done < <(findmnt -rno TARGET -S "$dev" 2>/dev/null || true)
	done
	[ "${#targets[@]}" -gt 0 ] || return 0
	mapfile -t sorted < <(printf '%s\n' "${targets[@]}" | awk '{ print length($0), $0 }' | sort -rn | cut -d' ' -f2-)
	for t in "${sorted[@]}"; do
		opts="$(findmnt -rno OPTIONS "$t" 2>/dev/null | head -n1)"
		case ",${opts:-}," in *,ro,*) continue ;; esac
		say "remounting $t read-only for the copy"
		run mount -o remount,ro "$t" || die "could not remount $t read-only: something has files there open for writing (apt, unattended-upgrades, update-initramfs, fwupd). Stop it (sudo systemctl stop apt-daily.timer apt-daily-upgrade.timer unattended-upgrades), check with 'sudo fuser -vm $t', and run again. Nothing was changed."
		RO_MOUNTS+=("$t")
	done
}

snap_create() {
	if [ -n "$SNAP_PV" ]; then
		if [ "$SNAP_PV_DIRTY" -eq 1 ]; then run wipefs -a "$SNAP_PV" >/dev/null; fi
		say "adding $SNAP_PV to $VG as a temporary PV"
		run pvcreate --yes "$SNAP_PV" >/dev/null
		PV_ADDED=1
		run vgextend "$VG" "$SNAP_PV" >/dev/null
		run pvchange --addtag "$SNAP_TAG" "$SNAP_PV" >/dev/null
	fi
	say "taking the snapshot $VG/$SNAP_NAME (the file system is frozen for a moment)"
	SNAP_CREATED=1
	if [ -n "$SNAP_PV" ]; then
		run lvcreate --yes -s -n "$SNAP_NAME" -L "${SNAP_BYTES}b" "$VG/$LV" "$SNAP_PV" >/dev/null
	else
		run lvcreate --yes -s -n "$SNAP_NAME" -L "${SNAP_BYTES}b" "$VG/$LV" >/dev/null
	fi
	if [ "$DRY" -eq 0 ]; then
		if [ -n "$SNAP_PV" ] && ! lvs --noheadings -o devices "$VG/$SNAP_NAME" | grep -q -- "$SNAP_PV"; then
			die "the snapshot's copy-on-write space did not end up on $SNAP_PV; stopping (nothing was copied)"
		fi
		[ -b "$(dm_path "$VG" "$SNAP_NAME")" ] || lvchange -ay -K "$VG/$SNAP_NAME"
	fi
	SRC_DEV="$(dm_path "$VG" "$SNAP_NAME")"
}

pick_nbd() {
	local d n
	for d in /sys/block/nbd[0-9]*; do
		[ -e "$d" ] || continue
		[ ! -e "$d/pid" ] || continue
		[ "$(cat "$d/size")" = 0 ] || continue
		n="${d##*/}"
		printf '/dev/%s' "$n"
		return 0
	done
	return 1
}

# Waits until the partitions of a just-attached or just-partitioned device have their nodes; asks the kernel to scan again.
wait_parts() { # disk count
	local n i p
	for i in $(seq 1 60); do
		n=0
		for p in $(seq 1 "$2"); do
			if [ -b "$(part_dev "$1" "$p")" ]; then n=$((n + 1)); fi
		done
		[ "$n" -ne "$2" ] || return 0
		case "$i" in 4 | 12 | 24)
			blockdev --rereadpt "$1" >/dev/null 2>&1 || true
			partx -a "$1" >/dev/null 2>&1 || true
			settle
			;;
		esac
		sleep 0.5
	done
	return 1
}

nbd_prepare() {
	IMG_BUILD="$OUT.partial"
	if [ "$COMPRESS" -eq 1 ]; then
		IMG_BUILD="$OUT.build"
	fi
	say "creating $IMG_BUILD ($(human "$DISK_BYTES") virtual)"
	run qemu-img create -q -f qcow2 "$IMG_BUILD" "$DISK_BYTES"
	if [ "$DRY" -eq 0 ]; then
		[ "$(cat /sys/module/nbd/parameters/max_part)" -gt 0 ] || die "the nbd module is loaded without partition support: sudo modprobe -r nbd && sudo modprobe nbd max_part=16, then run again"
		NBD="$(pick_nbd)" || die "no free /dev/nbdN device"
	else
		NBD="$(pick_nbd || echo /dev/nbd0)"
	fi
	# 9>&-: the daemon outlives this script after a crash and must not keep the lock file
	run qemu-nbd --connect="$NBD" --format=qcow2 "$IMG_BUILD" 9>&-
	write_new_dump "$BIGDIR/new.sfdisk"
	plan_note "# new partition table of the image:"
	plan_note "$(sed 's/^/#   /' "$BIGDIR/new.sfdisk")"
	run_in "$BIGDIR/new.sfdisk" sfdisk --quiet "$NBD"
	settle
	if [ "$DRY" -eq 0 ]; then
		wait_parts "$NBD" "${#P_NUM[@]}" || die "the partitions of $NBD did not appear"
	fi
}

# copy_range SRC DST OFFSET_BYTES SIZE_BYTES: a block copy that skips all-zero blocks (the image is sparse) and fsyncs, so that
# a write error on the NAS fails the copy. Only plain dd flags: offsets are whole MiB, no iflag/oflag.
copy_range() {
	local src="$1" dst="$2" off="$3" size="$4"
	if [ "$DRY" -eq 1 ]; then
		if command -v pv >/dev/null 2>&1; then
			printf '+ pv -pterb %s-s %s -S %s | dd of=%s bs=1M seek=%s conv=sparse,fsync status=none\n' "${RATE:+-L $RATE }" "$size" "$src" "$dst" "$((off / MIB))" >&2
		else
			printf '+ dd if=%s of=%s bs=1M seek=%s conv=sparse,fsync status=progress\n' "$src" "$dst" "$((off / MIB))" >&2
		fi
		return 0
	fi
	if command -v pv >/dev/null 2>&1; then
		# shellcheck disable=SC2086
		pv -pterb ${RATE:+-L "$RATE"} -s "$size" -S "$src" | dd of="$dst" bs=1M seek="$((off / MIB))" conv=sparse,fsync status=none
	else
		dd if="$src" of="$dst" bs=1M count=$(((size + MIB - 1) / MIB)) seek="$((off / MIB))" conv=sparse,fsync status=progress
	fi
}

sha_dev() { # device size
	if command -v pv >/dev/null 2>&1; then
		pv -pterb -s "$2" "$1" | sha256sum | awk '{ print $1 }'
	else
		sha256sum "$1" | awk '{ print $1 }'
	fi
}

copy_other_partitions() {
	local i
	for i in "${!P_NUM[@]}"; do
		[ "$i" -ne "$PV_IDX" ] || continue
		say "copying partition ${P_NUM[$i]} ($(human $((P_SIZE[i] * 512)))) as it is"
		copy_range "$(part_dev "$SRC_DISK" "${P_NUM[$i]}")" "$(part_dev "$NBD" "${P_NUM[$i]}")" 0 $((P_SIZE[i] * 512))
	done
	# what was copied, as the source has it now (still read-only here): the finished image is compared against this at the end
	for i in "${!P_NUM[@]}"; do
		[ "$i" -ne "$PV_IDX" ] || continue
		if [ "$DRY" -eq 1 ]; then
			plan_note "# sha256sum of $(part_dev "$SRC_DISK" "${P_NUM[$i]}"), compared with the image's partition at the end"
		else
			say "hashing partition ${P_NUM[$i]} of the source"
			P_SHA[i]="$(sha_dev "$(part_dev "$SRC_DISK" "${P_NUM[$i]}")" $((P_SIZE[i] * 512)))"
		fi
	done
}

# Waits for the background job COPY_PID (started in its own process group) while watching the snapshot; sets JOB_RC. When the
# snapshot gets too full (or is invalid) the job is stopped, the mounts and the snapshot are removed and the run ends.
watch_job() { # what happens to the result
	JOB_RC=0
	while kill -0 "$COPY_PID" 2>/dev/null; do
		if [ "$MODE" = live ] && snap_bad "$SNAP_ABORT_PCT"; then
			SNAP_ABORT="the snapshot of $VG/$LV is ${SNAP_PCT}% full (state $SNAP_ATTR)"
			kill_copy
			break
		fi
		sleep 2
	done
	if [ -n "$COPY_PID" ]; then
		wait "$COPY_PID" || JOB_RC=$?
		COPY_PID=''
	fi
	# A failed job may be the symptom of a snapshot that filled up (reads from an invalid snapshot fail)
	if [ -z "$SNAP_ABORT" ] && [ "$MODE" = live ] && snap_bad 100; then
		SNAP_ABORT="the snapshot of $VG/$LV filled up (state $SNAP_ATTR)"
	fi
	if [ -n "$SNAP_ABORT" ]; then
		copy_unmount || true
		teardown_snapshot || true
		die "$SNAP_ABORT, so $1. The root file system changes too fast for --snap-size $SNAP_SIZE: run again with a bigger --snap-size (and a bigger --snap-pv), stop busy services first, or use --mode cold."
	fi
}

# Copies the root LV into the new LVM partition at the offset where the first extent will be, and watches the snapshot.
copy_root() {
	local dst rc=0
	dst="$(part_dev "$NBD" "$PV_NUM")"
	if [ "$DRY" -eq 1 ]; then
		copy_root_dry "$dst"
		return 0
	fi
	# The job gets its own process group, so that stopping it stops rsync/tar and everything below them.
	set -m
	if [ "$COPY_KIND" = file ]; then
		file_copy_prepare "$dst"
		say "copying $VG/$LV file by file ($(human "$USED_BYTES") used of $(human "$LV_BYTES")) from ${SRC_DEV}$([ "$MODE" = live ] && echo " (snapshot)") with $([ "$USE_TAR" -eq 1 ] && echo tar || echo rsync)"
		file_copy_job 9>&- &
	else
		[ "$(blockdev --getsize64 "$SRC_DEV")" -eq "$LV_BYTES" ] || die "$SRC_DEV does not have the size of $VG/$LV"
		say "copying $VG/$LV block by block ($(human "$LV_BYTES")) from ${SRC_DEV}$([ "$MODE" = live ] && echo " (snapshot)")"
		copy_range "$SRC_DEV" "$dst" "$PV_ALIGN" "$LV_BYTES" 9>&- &
	fi
	COPY_PID=$!
	set +m
	watch_job "the copy would be corrupt and was stopped"
	rc="$JOB_RC"
	[ "$rc" -eq 0 ] || die "copying $VG/$LV failed (status $rc)"
	if [ "$COPY_KIND" = file ]; then
		file_copy_finish
		copy_unmount || die "could not unmount the copy"
	fi
	if [ "$MODE" = live ]; then say "snapshot peaked at ${SNAP_PEAK}% of $SNAP_SIZE"; fi
}

# Sets SNAP_PCT and SNAP_ATTR; status 0 when the snapshot is invalid or at least $1 percent full.
snap_bad() {
	local line pct attr
	line="$(lvs --noheadings -o snap_percent,lv_attr "$VG/$SNAP_NAME" 2>/dev/null || true)"
	read -r pct attr <<<"$line" || true
	pct="${pct%%.*}"
	[[ "${pct:-}" =~ ^[0-9]+$ ]] || pct=0
	SNAP_PCT="$pct"
	SNAP_ATTR="${attr:-}"
	[ "$pct" -le "$SNAP_PEAK" ] || SNAP_PEAK="$pct"
	[ "${attr:4:1}" = I ] || [ "${attr:0:1}" = S ] || [ "$pct" -ge "$1" ]
}

# Swap files named in the source's fstab (regular files only): their content is stale memory, so they are not copied but
# recreated empty in the new file system, with the same size and swap UUID, so that fstab stays valid.
find_swap_files() { # source mount
	local p f
	SWAP_PATHS=() SWAP_SIZES=() SWAP_UUIDS=()
	[ -f "$1/etc/fstab" ] || return 0
	while read -r p; do
		f="$1$p"
		[ -f "$f" ] && [ ! -L "$f" ] || continue
		SWAP_PATHS+=("$p")
		SWAP_SIZES+=("$(stat -c %s "$f")")
		SWAP_UUIDS+=("$(blkid -p -s UUID -o value "$f" 2>/dev/null || true)")
	done < <(awk '$1 ~ /^\// && $3 == "swap" { print $1 }' "$1/etc/fstab")
}

# File copy, step 1: a new ext4 in the image's root LV (the LV itself does not exist yet: a loop device on the place where it
# will be), with the UUID, label, block size, inode size and count, reserved space and features of the source; the source and the
# new file system are mounted.
file_copy_prepare() { # image partition
	local opts=ro i
	say "making the new root file system (UUID $FS_UUID${FS_LABEL:+, label $FS_LABEL}, ${FS_BS}-byte blocks, $FS_INODES inodes)"
	LOOP_DST="$(losetup --find --show -o "$PV_ALIGN" --sizelimit "$LV_BYTES" "$1")"
	mke2fs -q -t ext4 -F -U "$FS_UUID" ${FS_LABEL:+-L "$FS_LABEL"} -b "$FS_BS" -I "$FS_ISIZE" -N "$FS_INODES" -m "$FS_RESV" \
		-O "none${FS_FEATURES:+,$FS_FEATURES}" -E nodiscard,lazy_itable_init=1,lazy_journal_init=1 "$LOOP_DST" ||
		die "mke2fs could not make the new file system with the features of the source ($FS_FEATURES); use --block-copy"
	mkdir -p "$WORK/src" "$WORK/dst"
	# a snapshot is clean (the freeze flushed the journal); a cold LV is read-only and was checked to be clean
	[ "$MODE" != cold ] || opts=ro,noload
	mount -o "$opts" "$SRC_DEV" "$WORK/src"
	MNT_SRC="$WORK/src"
	# errors=remount-ro: a write error (NAS full or gone) turns the new file system read-only and fails the copy
	mount -o errors=remount-ro,noinit_itable "$LOOP_DST" "$WORK/dst"
	MNT_DST="$WORK/dst"
	find_swap_files "$MNT_SRC"
	for i in "${!SWAP_PATHS[@]}"; do
		say "swap file ${SWAP_PATHS[$i]} ($(human "${SWAP_SIZES[$i]}")) is not copied; it is recreated empty afterwards"
	done
}

# File copy, step 2 (runs in the background): every file of the source mount, with owners, modes, hard links, ACLs, xattrs
# and holes. /proc, /sys, /dev, /run and /tmp are copied as directories (with their modes) but without their contents.
file_copy_job() {
	local rc=0 i rx=("${RSYNC_EXCLUDES[@]}") tx=("${TAR_EXCLUDES[@]}")
	for i in "${!SWAP_PATHS[@]}"; do
		rx+=(--exclude="${SWAP_PATHS[$i]}")
		tx+=(--exclude=".${SWAP_PATHS[$i]}")
	done
	if [ "$USE_TAR" -eq 1 ]; then
		if [ -n "$RATE" ] && command -v pv >/dev/null 2>&1; then
			tar -C "$MNT_SRC" --one-file-system --xattrs --acls --numeric-owner --sparse "${tx[@]}" -cf - . | pv -q -L "$RATE" |
				tar -C "$MNT_DST" --xattrs --acls --numeric-owner -xpf - || rc=$?
		else
			tar -C "$MNT_SRC" --one-file-system --xattrs --acls --numeric-owner --sparse "${tx[@]}" -cf - . |
				tar -C "$MNT_DST" --xattrs --acls --numeric-owner -xpf - || rc=$?
		fi
	else
		# any non-zero status is a failure: a snapshot does not change, so not even "file vanished" (24) can be innocent
		rsync -aHAXS --numeric-ids --one-file-system --info=progress2 "${rx[@]}" ${RATE:+--bwlimit="$RATE"} "$MNT_SRC/" "$MNT_DST/" || rc=$?
	fi
	return "$rc"
}

# File copy, step 3: the swap files, then everything on the new file system must be on the NAS without a pending error.
file_copy_finish() {
	local i f
	SWAP_LOG=''
	for i in "${!SWAP_PATHS[@]}"; do
		f="$MNT_DST${SWAP_PATHS[$i]}"
		mkdir -p "$(dirname -- "$f")"
		rm -f -- "$f"
		fallocate -l "${SWAP_SIZES[$i]}" "$f" || die "cannot allocate the swap file ${SWAP_PATHS[$i]} (${SWAP_SIZES[$i]} bytes) in the new file system"
		chmod 600 "$f"
		mkswap -q ${SWAP_UUIDS[$i]:+-U "${SWAP_UUIDS[$i]}"} "$f" >/dev/null || die "mkswap failed on the recreated swap file ${SWAP_PATHS[$i]}"
		SWAP_LOG="$SWAP_LOG${SWAP_LOG:+; }${SWAP_PATHS[$i]} ($(human "${SWAP_SIZES[$i]}"), recreated empty${SWAP_UUIDS[$i]:+, UUID ${SWAP_UUIDS[$i]}})"
		say "recreated swap file ${SWAP_PATHS[$i]} ($(human "${SWAP_SIZES[$i]}"))"
	done
	case ",$(findmnt -rno OPTIONS "$MNT_DST")," in *,ro,*) die "the new root file system went read-only during the copy (a write error on the output location); nothing was published" ;; esac
	syncfs "$MNT_DST" || die "writing the new root file system to the output location failed (sync reported an error); nothing was published"
}

copy_root_dry() { # image partition
	if [ "$COPY_KIND" = file ]; then
		say "copying $VG/$LV file by file with $([ "$USE_TAR" -eq 1 ] && echo tar || echo rsync)"
		run losetup --find --show -o "$PV_ALIGN" --sizelimit "$LV_BYTES" "$1"
		run mke2fs -q -t ext4 -F -U "${FS_UUID:-<uuid of the source>}" ${FS_LABEL:+-L "$FS_LABEL"} -b "${FS_BS:-<bs>}" -I "${FS_ISIZE:-<inode size>}" -N "${FS_INODES:-<inodes>}" -m "${FS_RESV:-<pct>}" -O "none,${FS_FEATURES:-<features of the source>}" -E nodiscard,lazy_itable_init=1,lazy_journal_init=1 "<loop>"
		run mount -o ro "$SRC_DEV" "$WORK/src"
		run mount -o errors=remount-ro,noinit_itable "<loop>" "$WORK/dst"
		plan_note "# swap files that /etc/fstab of the snapshot names (e.g. /swap.img) are excluded and recreated: fallocate -l <size>, chmod 600, mkswap -U <uuid>"
		if [ "$USE_TAR" -eq 1 ]; then
			run tar -C "$WORK/src" --one-file-system --xattrs --acls --numeric-owner --sparse "${TAR_EXCLUDES[@]}" -cf - . "|" tar -C "$WORK/dst" --xattrs --acls --numeric-owner -xpf -
		else
			run rsync -aHAXS --numeric-ids --one-file-system --info=progress2 "${RSYNC_EXCLUDES[@]}" ${RATE:+--bwlimit="$RATE"} "$WORK/src/" "$WORK/dst/"
		fi
		run sync -f "$WORK/dst"
		run umount "$WORK/dst" "$WORK/src"
		run losetup -d "<loop>"
	else
		say "copying $VG/$LV block by block"
		copy_range "$SRC_DEV" "$1" "$PV_ALIGN" "$LV_BYTES"
	fi
	[ "$MODE" != live ] || plan_note "# while it runs: lvs -o snap_percent $VG/$SNAP_NAME every 2 s; abort and clean up at ${SNAP_ABORT_PCT}%"
}

# Ubuntu's installer writes the root device into /etc/fstab as /dev/disk/by-id/dm-uuid-LVM-<VG uuid><LV uuid>. The new VG and LV
# have other UUIDs, so in the COPY's fstab that name is replaced by the device-mapper name, which is the same as before.
fix_fstab() { # mount point of the copy
	local f="$1/etc/fstab" old="LVM-${SRC_VG_UUID}${SRC_LV_UUID}"
	[ -f "$f" ] || return 0
	if grep -q -- "$old" "$f"; then
		sed -i -E "s#(/dev/disk/by-id/)?dm-uuid-$old#$LV_DEV#g" "$f"
		FSTAB_FIXED=1
		say "the copy's /etc/fstab named the root LV by its UUID; it now says $LV_DEV"
	fi
}

# An LVM devices file lists the PV ids of the machine's disks. The image's PV has a new id, so LVM in the VM would ignore the disk
# (and a dracut initramfs would not find the root). Without the file LVM scans all devices, which is right in a VM.
fix_devices_file() { # mount point of the copy
	local f="$1/etc/lvm/devices/system.devices" conf="$1/etc/lvm/lvm.conf" setting
	setting="$(grep -E '^[[:space:]]*use_devicesfile' "$conf" 2>/dev/null | head -n1 | tr -s ' \t' ' ' || true)"
	DEVFILE_NOTE="lvm.conf:${setting:- use_devicesfile not set (default)}"
	if [ -e "$f" ]; then
		mv -- "$f" "$f.nuc-$(date +%Y%m%d)"
		DEVFILE_NOTE="$DEVFILE_NOTE; /etc/lvm/devices/system.devices existed (it lists the source's PV id) and was renamed to system.devices.nuc-$(date +%Y%m%d) in the copy"
		say "the copy's LVM devices file was renamed (it listed the source's PV id)"
	else
		DEVFILE_NOTE="$DEVFILE_NOTE; no /etc/lvm/devices/system.devices in the source"
	fi
}

# --fix-netplan: the netplan files of the NUC match its NIC by MAC address and rename it; the VM's NIC has another MAC.
fix_netplan() { # mount point of the copy
	local d="$1/etc/netplan" f n=0
	[ -d "$d" ] || { NETPLAN_NOTE="--fix-netplan: the copy has no /etc/netplan"; return 0; }
	mkdir -p "$d/nuc-old"
	for f in "$d"/*.yaml; do
		[ -e "$f" ] || continue
		mv -- "$f" "$d/nuc-old/"
		n=$((n + 1))
	done
	cat >"$d/01-neo-vm.yaml" <<'EOF'
network:
  version: 2
  ethernets:
    neo-vm-nic:
      match:
        name: "e*"
      dhcp4: true
      dhcp-identifier: mac
EOF
	chmod 600 "$d/01-neo-vm.yaml"
	if [ -d "$1/etc/cloud" ]; then
		mkdir -p "$1/etc/cloud/cloud.cfg.d"
		printf 'network: {config: disabled}\n' >"$1/etc/cloud/cloud.cfg.d/99-disable-network-config.cfg"
		chmod 644 "$1/etc/cloud/cloud.cfg.d/99-disable-network-config.cfg"
	fi
	NETPLAN_NOTE="--fix-netplan: $n file(s) moved to /etc/netplan/nuc-old/, 01-neo-vm.yaml (DHCP on any e* NIC, client id from the MAC) written$([ -d "$1/etc/cloud" ] && echo ", cloud-init network config disabled")"
	say "the copy's netplan now does DHCP on any NIC (the old files are in /etc/netplan/nuc-old)"
}

# fsck of the copies (the copies only: nothing on the source is touched), and the facts for the manifest.
check_copies() {
	local i p fs dev rc
	INFO_OS='' INFO_KERNELS='' INFO_FSTAB='' INFO_NETPLAN=''
	if [ "$SKIP_FSCK" -eq 0 ]; then
		for i in "${!P_NUM[@]}"; do
			[ "$i" -ne "$PV_IDX" ] || continue
			p="${P_NUM[$i]}"
			dev="$(part_dev "$NBD" "$p")"
			fs="$(blkid -s TYPE -o value "$dev" 2>/dev/null || true)"
			case "$fs" in
			ext2 | ext3 | ext4)
				# read-only: the copy must stay what the source was (it is compared by hash at the end); the source was
				# remounted read-only, so its journal was flushed
				say "checking the copy of partition $p ($fs)"
				rc=0
				run e2fsck -fn "$dev" >"$BIGDIR/fsck-$p.txt" 2>&1 || rc=$?
				[ "$DRY" -eq 1 ] || [ "$rc" -lt 4 ] || { tail -n 8 "$BIGDIR/fsck-$p.txt" >&2; die "e2fsck -fn of the copy of partition $p returned $rc: the source file system was not consistent while it was copied (was something writing to it? was it shut down cleanly?)"; }
				;;
			vfat)
				if command -v fsck.vfat >/dev/null 2>&1; then
					rc=0
					run fsck.vfat -n "$dev" >"$BIGDIR/fsck-$p.txt" 2>&1 || rc=$?
					[ "$DRY" -eq 1 ] || [ "$rc" -lt 2 ] || { tail -n 8 "$BIGDIR/fsck-$p.txt" >&2; die "fsck.vfat -n of the copy of partition $p returned $rc"; }
				fi
				;;
			esac
		done
	fi
	[ "$PLAIN" -eq 0 ] || return 0
	if [ "$DRY" -eq 1 ]; then
		plan_note "# then: e2fsck -fn on the copies of ext4 partitions and fsck.vfat -n on the ESP copy (read-only: a non-zero result stops the run)"
		plan_note "# then: losetup -o $PV_ALIGN --sizelimit $LV_BYTES $(part_dev "$NBD" "$PV_NUM"); e2fsck -fn <loop> (non-zero stops the run); mount <loop>; in the copy: replace the dm-uuid-LVM-... root device in /etc/fstab by /dev/mapper/$VG-$LV, rename an LVM devices file$([ "$FIX_NETPLAN" -eq 1 ] && echo ", replace the netplan files"); read os-release and fstab; sync -f; umount; losetup -d"
		return 0
	fi
	LOOP="$(losetup --find --show -o "$PV_ALIGN" --sizelimit "$LV_BYTES" "$(part_dev "$NBD" "$PV_NUM")")"
	case "$FSTYPE" in
	ext2 | ext3 | ext4)
		MNT="$WORK/mnt"
		mkdir -p "$MNT"
		# read-write: the copy gets its journal replayed (a block copy of a cold LV) and its configuration fixed
		if mount -o errors=remount-ro "$LOOP" "$MNT" 2>/dev/null; then
			fix_fstab "$MNT"
			fix_devices_file "$MNT"
			if [ "$FIX_NETPLAN" -eq 1 ]; then fix_netplan "$MNT"; fi
			INFO_OS="$(sed -n 's/^PRETTY_NAME=//p' "$MNT/etc/os-release" 2>/dev/null | tr -d '"' || true)"
			# shellcheck disable=SC2012
			INFO_KERNELS="$(ls "$MNT/lib/modules" 2>/dev/null | tr '\n' ' ' || true)"
			INFO_FSTAB="$(grep -v '^[[:space:]]*#' "$MNT/etc/fstab" 2>/dev/null | grep -v '^[[:space:]]*$' || true)"
			# shellcheck disable=SC2012
			INFO_NETPLAN="$(ls "$MNT/etc/netplan" 2>/dev/null | tr '\n' ' ' || true)"
			# test hook (only inside the test VM): flips one byte of a file, keeping its size and times, to prove that the content
				# check of the finished image catches it
				if [ "${NEO_DISK_IMAGE_TEST_VM:-}" = 1 ] && [ -n "${NEO_DISK_IMAGE_TEST_CORRUPT:-}" ]; then
					touch -r "$MNT/$NEO_DISK_IMAGE_TEST_CORRUPT" "$BIGDIR/ts"
					printf 'X' | dd of="$MNT/$NEO_DISK_IMAGE_TEST_CORRUPT" bs=1 count=1 conv=notrunc status=none
					touch -r "$BIGDIR/ts" "$MNT/$NEO_DISK_IMAGE_TEST_CORRUPT"
				fi
				syncfs "$MNT" || die "writing the changes to the copy failed"
			umount "$MNT"
		else
			die "the copy of the root file system cannot be mounted read-write (to fix fstab and the devices file): the copy is broken. Nothing was published."
		fi
		MNT=''
		if [ "$SKIP_FSCK" -eq 0 ]; then
			say "checking the copy of $VG/$LV (read-only check)"
			rc=0
			e2fsck -fn "$LOOP" >"$BIGDIR/fsck.txt" 2>&1 || rc=$?
			if [ "$rc" -ne 0 ]; then
				tail -n 8 "$BIGDIR/fsck.txt" >&2
				die "e2fsck -fn of the copy of the root file system returned $rc. A copy made from a clean snapshot has no reason to be inconsistent: a write error on the output location is the likely cause. Nothing was published."
			fi
		fi
		;;
	esac
	losetup -d "$LOOP"
	LOOP=''
}

write_lvm_conf() { # image partition
	mkdir -p "$BIGDIR/lvm/lock"
	cat >"$BIGDIR/lvm/lvm.conf" <<EOF
devices {
	filter = [ "a|^${1}\$|", "r|.*|" ]
	obtain_device_list_from_udev = 0
	use_devicesfile = 0
	dir = "$BIGDIR/lvm/dev/"
}
global {
	locking_dir = "$BIGDIR/lvm/lock"
}
EOF
}

verify_lvm_layout() { # image partition
	local pe_start ranges size
	pe_start="$(tlvm pvs --noheadings --nosuffix --units b -o pe_start "$1" | tr -d ' ')"
	size="$(tlvm lvs --noheadings --nosuffix --units b -o lv_size "$VG/$LV" | tr -d ' ')"
	ranges="$(tlvm lvs --noheadings -o seg_pe_ranges "$VG/$LV" | tr -d ' ')"
	[ "$pe_start" -eq "$PV_ALIGN" ] || die "the image's PV starts its data at $pe_start, not at $PV_ALIGN: the copy would be misplaced"
	[ "$size" -eq "$LV_BYTES" ] || die "the image's LV has $size bytes, not $LV_BYTES"
	[ "$ranges" = "${1}:0-$((LV_EXTENTS - 1))" ] || die "the image's LV is not one run from the first extent ($ranges)"
}

# Writes the LVM metadata of the new PV/VG/LV last. The data is already where the first extent starts, so nothing here moves it.
write_lvm() {
	local part
	if [ "$DRY" -eq 0 ] && [ -z "$NBD" ]; then attach_rw; fi # the content check closed the image
	part="$(part_dev "$NBD" "$PV_NUM")"
	say "writing the LVM metadata of the image: PV on partition $PV_NUM, VG $VG, LV $LV"
	if [ "$DRY" -eq 0 ]; then
		write_lvm_conf "$part"
	else
		plan_note "# (with a private LVM_SYSTEM_DIR whose filter accepts only $part, so that the VG name '$VG' of the source is not seen twice)"
	fi
	run tlvm pvcreate --yes --dataalignment 1m "$part" >/dev/null
	run tlvm vgcreate -s "${EXT_BYTES}b" "$VG" "$part" >/dev/null
	run tlvm lvcreate --yes -an --zero n --wipesignatures n -n "$LV" -l "$LV_EXTENTS" "$VG" >/dev/null
	settle
	[ "$DRY" -eq 1 ] && return 0
	verify_lvm_layout "$part"
}

# Attaches the (closed) image file read-only as NBD, without the host's caches (O_DIRECT) so that reads come from the output
# location and not from memory; when qemu-nbd refuses --cache=none it is attached with caches, loudly.
attach_ro() {
	sync
	echo 3 >/proc/sys/vm/drop_caches 2>/dev/null || true
	NBD="$(pick_nbd)" || die "no free /dev/nbdN device for the verification"
	if [ "${NEO_DISK_IMAGE_TEST_NO_DIRECT:-}" = 1 ] || ! qemu-nbd --connect="$NBD" --read-only --cache=none --format=qcow2 "$IMG_BUILD" 9>&- 2>/dev/null; then
		if [ -z "$CACHE_NOTE" ]; then
			CACHE_NOTE="qemu-nbd --cache=none failed here, the written image was read back through the host's caches (reads may come from memory instead of the output location)"
			warn "$CACHE_NOTE"
		fi
		qemu-nbd --connect="$NBD" --read-only --format=qcow2 "$IMG_BUILD" 9>&- || die "cannot attach the finished image for the verification"
	fi
	blockdev --rereadpt "$NBD" >/dev/null 2>&1 || true
	settle
	wait_parts "$NBD" "${#P_NUM[@]}" || die "the partitions of the finished image did not appear"
}

attach_rw() {
	NBD="$(pick_nbd)" || die "no free /dev/nbdN device"
	qemu-nbd --connect="$NBD" --format=qcow2 "$IMG_BUILD" 9>&- || die "cannot attach the image again"
	blockdev --rereadpt "$NBD" >/dev/null 2>&1 || true
	settle
	wait_parts "$NBD" "${#P_NUM[@]}" || die "the partitions of the image did not appear"
}

# The compare runs in the background like the copy (own process group, snapshot watched).
compare_job() {
	rsync -aHAXc -n --itemize-changes --numeric-ids --one-file-system -O --modify-window=1 --delete "${CMP_EXCL[@]}" \
		"$MNT_SRC/" "$MNT_DST/" 2>"$BIGDIR/compare.err" | head -n 5000 >"$BIGDIR/compare.txt"
}

# Content check of the written root file system: the image is closed and attached again read-only without caches, its root
# file system is mounted read-only and compared, file by file with checksums, against the (still existing) read-only snapshot.
# Only what the tool rewrites on purpose is left out: the fstab (checked against the expected text instead), the contents of
# /proc /sys /dev /run /tmp, swap files (checked by size), an LVM devices file, with --fix-netplan the netplan files.
verify_content() {
	local i p exp
	[ "$PLAIN" -eq 0 ] || return 0
	case "$FSTYPE" in ext2 | ext3 | ext4) ;; *)
		COMPARE_NOTE="not done (the root file system is ${FSTYPE:-unknown}, not ext4)"
		warn "the content of the root file system is not compared: $COMPARE_NOTE"
		return 0
		;;
	esac
	say "comparing the written root file system with the snapshot, file by file with checksums (reads everything again)"
	CMP_EXCL=("${RSYNC_EXCLUDES[@]}" --exclude=/lost+found --exclude=/etc/fstab '--exclude=/etc/lvm/devices/system.devices*')
	for p in "${SWAP_PATHS[@]}"; do CMP_EXCL+=(--exclude="$p"); done
	if [ "$FIX_NETPLAN" -eq 1 ]; then
		CMP_EXCL+=('--exclude=/etc/netplan/*.yaml' --exclude=/etc/netplan/nuc-old)
	fi
	if [ "$DRY" -eq 1 ]; then
		plan_note "# detach the image, attach it again read-only with --cache=none; losetup -r on its root partition; mount -o ro,noload the image's root file system and the snapshot; drop caches"
		plan_note "# rsync -aHAXc -n --itemize-changes --numeric-ids --one-file-system -O --modify-window=1 --delete ${CMP_EXCL[*]} <snapshot>/ <image root>/    (any output line fails the run)"
		plan_note "# then: the image's /etc/fstab equals the snapshot's with the root device rewritten; recreated swap files have the size of the original"
		return 0
	fi
	if [ "$MODE" = cold ] && [ "$COPY_KIND" = block ]; then
		exp="$(dumpe2fs -h "$SRC_DEV" 2>/dev/null || true)"
		if [[ "$exp" == *needs_recovery* ]]; then
			COMPARE_NOTE="not done (cold block copy of a file system with an unreplayed journal: the copy has it replayed, the source read-only has not)"
			warn "the content of the root file system is not compared: $COMPARE_NOTE"
			return 0
		fi
	fi
	detach_nbd_dev "$NBD" || die "could not disconnect $NBD"
	NBD=''
	attach_ro
	LOOP_DST="$(losetup --find --show -r -o "$PV_ALIGN" --sizelimit "$LV_BYTES" "$(part_dev "$NBD" "$PV_NUM")")"
	mkdir -p "$WORK/src" "$WORK/dst"
	mount -o ro,noload "$SRC_DEV" "$WORK/src"
	MNT_SRC="$WORK/src"
	if [ "$FIX_NETPLAN" -eq 1 ]; then
		# the file added by --fix-netplan; the whole directory when the source has none (rsync cannot delete it non-empty)
		if [ -d "$MNT_SRC/etc/cloud/cloud.cfg.d" ]; then
			CMP_EXCL+=(--exclude=/etc/cloud/cloud.cfg.d/99-disable-network-config.cfg)
		else
			CMP_EXCL+=(--exclude=/etc/cloud/cloud.cfg.d)
		fi
	fi
	mount -o ro,noload "$LOOP_DST" "$WORK/dst" || die "the written root file system cannot be mounted read-only from the finished image. Nothing was published."
	MNT_DST="$WORK/dst"
	echo 3 >/proc/sys/vm/drop_caches 2>/dev/null || true
	set -m
	compare_job 9>&- &
	COPY_PID=$!
	set +m
	watch_job "the check of the written image cannot be completed and was stopped"
	if [ "$JOB_RC" -ne 0 ] || [ -s "$BIGDIR/compare.txt" ]; then
		head -n 20 "$BIGDIR/compare.txt" >&2
		head -n 5 "$BIGDIR/compare.err" >&2
		die "the root file system in the written image differs from the snapshot (rsync status $JOB_RC; the lines above, 20 at most, are rsync's itemized differences). A write to the output location was lost or corrupted. Nothing was published."
	fi
	if [ -f "$MNT_SRC/etc/fstab" ]; then
		exp="$BIGDIR/fstab.expected"
		if [ "$FSTAB_FIXED" -eq 1 ]; then
			sed -E "s#(/dev/disk/by-id/)?dm-uuid-LVM-${SRC_VG_UUID}${SRC_LV_UUID}#$LV_DEV#g" "$MNT_SRC/etc/fstab" >"$exp"
		else
			cp "$MNT_SRC/etc/fstab" "$exp"
		fi
		cmp -s "$exp" "$MNT_DST/etc/fstab" || die "/etc/fstab in the written image is not the snapshot's fstab with the root device rewritten. Nothing was published."
	fi
	for i in "${!SWAP_PATHS[@]}"; do
		[ "$(stat -c %s "$MNT_DST${SWAP_PATHS[$i]}" 2>/dev/null)" = "${SWAP_SIZES[$i]}" ] || die "the recreated swap file ${SWAP_PATHS[$i]} in the written image has the wrong size. Nothing was published."
	done
	copy_unmount || die "could not unmount the compared file systems"
	detach_nbd_dev "$NBD" || die "could not disconnect $NBD"
	NBD=''
	exp=''
	if [ "${#SWAP_PATHS[@]}" -gt 0 ]; then exp=" (size checked)"; fi
	p=''
	if [ "$FIX_NETPLAN" -eq 1 ]; then p=", the netplan files"; fi
	COMPARE_NOTE="every file of the written root file system compared by checksum with the snapshot (rsync -aHAXc -n --delete: contents, owners, modes, ACLs, xattrs, hard links, symlinks; excluded: contents of /proc /sys /dev /run /tmp, lost+found, swap files$exp, an LVM devices file$p; /etc/fstab compared with the expected rewritten text; directory times and sub-second file times ignored)"
}

# The finished image is attached again, read-only and without caches, and checked from what is really in the file: the raw
# partitions against the hashes of the source, the root file system with e2fsck -n, the LVM layout.
verify_image() {
	local i dev part got rc
	say "verifying the finished image (attached again read-only, caches dropped)"
	if [ "$DRY" -eq 1 ]; then
		plan_note "# qemu-nbd --connect=<nbd> --read-only --cache=none $IMG_BUILD; sha256sum of the raw partitions against the source; e2fsck -fn of the root file system; the LVM layout; qemu-nbd -d"
		return 0
	fi
	attach_ro
	for i in "${!P_NUM[@]}"; do
		[ "$i" -ne "$PV_IDX" ] || continue
		dev="$(part_dev "$NBD" "${P_NUM[$i]}")"
		got="$(sha_dev "$dev" $((P_SIZE[i] * 512)))"
		[ "$got" = "${P_SHA[$i]}" ] || die "partition ${P_NUM[$i]} of the finished image differs from the source (hash $got, expected ${P_SHA[$i]}): a write to the output location was lost. Nothing was published."
	done
	if [ "$PLAIN" -eq 0 ]; then
		part="$(part_dev "$NBD" "$PV_NUM")"
		case "$FSTYPE" in
		ext2 | ext3 | ext4)
			if [ "$SKIP_FSCK" -eq 0 ]; then
				LOOP="$(losetup --find --show -r -o "$PV_ALIGN" --sizelimit "$LV_BYTES" "$part")"
				rc=0
				e2fsck -fn "$LOOP" >"$BIGDIR/fsck-final.txt" 2>&1 || rc=$?
				if [ "$rc" -ne 0 ]; then
					tail -n 8 "$BIGDIR/fsck-final.txt" >&2
					die "e2fsck -fn of the root file system in the finished image returned $rc. Nothing was published."
				fi
				got="$(dumpe2fs -h "$LOOP" 2>/dev/null || true)"
				[[ "$got" != *"FS Error count"* ]] || die "the root file system in the finished image has recorded errors. Nothing was published."
				losetup -d "$LOOP"
				LOOP=''
			fi
			;;
		esac
		write_lvm_conf "$part"
		verify_lvm_layout "$part"
	fi
	detach_nbd_dev "$NBD" || die "could not disconnect $NBD"
	NBD=''
}

finish_image() {
	local base sum
	if [ "$DRY" -eq 0 ]; then
		detach_nbd_dev "$NBD" || die "could not disconnect $NBD"
		NBD=''
	else
		printf '+ qemu-nbd -d %s\n' "$NBD" >&2
	fi
	say "checking the image"
	run qemu-img check -q "$IMG_BUILD"
	verify_image
	if [ "$COMPRESS" -eq 1 ]; then
		say "compressing (second pass)"
		run qemu-img convert -p -c -O qcow2 "$IMG_BUILD" "$OUT.partial"
		run qemu-img check -q "$OUT.partial"
		run qemu-img compare -f qcow2 -F qcow2 "$IMG_BUILD" "$OUT.partial"
		run rm -f -- "$IMG_BUILD"
	fi
	run mv -f -- "$OUT.partial" "$OUT"
	DONE=1
	base="$(basename -- "$OUT")"
	say "writing the SHA-256"
	if [ "$DRY" -eq 1 ]; then
		printf '+ sha256sum %s > %s.sha256\n+ write %s.manifest.txt\n' "$base" "$OUT" "$OUT" >&2
		return 0
	fi
	if command -v pv >/dev/null 2>&1; then
		sum="$(pv -pterb "$OUT" | sha256sum | awk '{ print $1 }')"
	else
		sum="$(sha256sum "$OUT" | awk '{ print $1 }')"
	fi
	printf '%s  %s\n' "$sum" "$base" >"$OUT.sha256"
	write_manifest "$sum"
}

write_manifest() {
	local base
	base="$(basename -- "$OUT")"
	{
		echo "neo-disk-image manifest"
		echo "======================="
		echo "tool:            neo-disk-image.sh v$TOOL_VERSION"
		echo "created (UTC):   $(date -u +%Y-%m-%dT%H:%M:%SZ)"
		echo "made on:         $(hostname)"
		echo "image:           $base"
		echo "sha256:          $1"
		echo "virtual size:    $(human "$DISK_BYTES") ($DISK_BYTES bytes), qcow2$([ "$COMPRESS" -eq 1 ] && echo ", compressed")"
		echo "mode:            $MODE$([ "$MODE" = live ] && echo " (LVM snapshot taken at the start of the copy, peak ${SNAP_PEAK}% of $SNAP_SIZE; crash-consistent)")"
		echo "verified:        after the copy the image file was closed and attached again read-only$([ -z "$CACHE_NOTE" ] && echo " with --cache=none (O_DIRECT)"); not booted. What was checked:"
		echo "                 - ESP and /boot (every partition but the LVM one): sha256 of the image's partition equals sha256 of the source partition taken while the source partition was read-only or unmounted"
		if [ "$PLAIN" -eq 0 ]; then
			echo "                 - root file system content: ${COMPARE_NOTE:-not compared}"
			echo "                 - root file system: e2fsck -fn clean$([ "$SKIP_FSCK" -eq 1 ] && echo " (skipped: --skip-fsck)"); LVM layout of the image (PV data start 1 MiB, one LV of the source's size)"
		fi
		[ -z "$CACHE_NOTE" ] || echo "                 - WARNING: $CACHE_NOTE"
		echo "kernel modules:  $([ "${#MODULES_LOADED[@]}" -gt 0 ] && echo "loaded by the tool and left loaded: ${MODULES_LOADED[*]}" || echo "none had to be loaded")"
		echo
		echo "source disk:     $SRC_DISK"
		lsblk -dno MODEL,SERIAL,SIZE "$SRC_DISK" | sed 's/  */ /g;s/^/                 /'
		if [ "$PLAIN" -eq 0 ]; then
			echo "root LV:         $VG/$LV, $LV_BYTES bytes, ${FSTYPE:-?}"
			if [ "$COPY_KIND" = file ]; then
				echo "root copy:       file by file ($([ "$USE_TAR" -eq 1 ] && echo tar || echo rsync)), new ext4 with the source's UUID $FS_UUID${FS_LABEL:+, label $FS_LABEL}"
				echo "swap files:      ${SWAP_LOG:-none named in fstab of the source}"
			else
				echo "root copy:       block by block"
			fi
			[ "$FSTAB_FIXED" -eq 0 ] || echo "fstab:           the root LV was named by its LVM UUID there; the copy's fstab now uses $LV_DEV"
			echo "LVM devices:     ${DEVFILE_NOTE:-not looked at}"
			echo "netplan:         ${NETPLAN_NOTE:-left as it was (use --fix-netplan, or see the runbook)}"
		fi
		echo "source OS:       ${INFO_OS:-unknown}"
		echo "source kernel:   $([ "$MODE" = live ] && uname -r || echo "(cold mode) kernels in the image: ${INFO_KERNELS:-unknown}")"
		echo "kernels in the image (/lib/modules): ${INFO_KERNELS:-unknown}"
		echo "netplan files:   ${INFO_NETPLAN:-none or unknown}"
		echo
		echo "partition table of the source (sfdisk --dump):"
		sfdisk --dump "$SRC_DISK" | sed 's/^/  /'
		echo
		echo "partition table of the image:"
		sed 's/^/  /' "$BIGDIR/new.sfdisk"
		echo
		echo "/etc/fstab of the image:"
		echo "${INFO_FSTAB:-  (not read)}" | sed 's/^/  /'
		echo
		echo "To use it:"
		echo "  1. Check:   sha256sum -c $base.sha256   and   qemu-img check $base"
		echo "  2. neod: New machine > Import a disk image, pick $base from the image library"
		echo "     (a NAS share added in Settings > Storage shows up under /mnt/neo/<name>). Firmware UEFI (OVMF), machine q35,"
		echo "     disk bus SATA for the first boot (the initramfs may only contain the source machine's drivers)."
		echo "  3. The VM must boot cleanly (console, network, every disk) before the source disk is wiped."
	} >"$OUT.manifest.txt"
}

main() {
	parse_args "$@"
	preflight_tools
	WORK="$(mktemp -d /run/neo-disk-image.XXXXXX)"
	trap cleanup EXIT
	make_bigdir
	trap 'exit 130' INT
	trap 'exit 143' TERM HUP
	[ "$DRY" -eq 0 ] || say "dry run: mutating commands are printed (with a leading +), not run"
	selftest_tools
	if [ -n "$SRC_DISK" ]; then SRC_DISK="$(readlink -f -- "$SRC_DISK")"; [ -b "$SRC_DISK" ] || die "--src-disk $SRC_DISK is not a block device"; fi

	detect_source
	[ "$PLAIN" -eq 1 ] || [ "$RSYNC_OK" -eq 1 ] || die "$RSYNC_WHY. The written root file system is checked against the snapshot with rsync -c, so rsync 3.x is needed even when the files are copied with tar."
	if [ "$MODE" = live ]; then
		load_module dm_snapshot
		if [ "$DRY" -eq 0 ] && ! dmsetup targets 2>/dev/null | grep -q '^snapshot'; then die "this kernel has no device-mapper snapshot target (the dm_snapshot module did not provide it)"; fi
	fi
	load_module nbd max_part=16
	[ "$PLAIN" -eq 1 ] || read_lv_facts
	[ "$PLAIN" -eq 0 ] || { LV_BYTES=0; PV_IDX=-1; PV_NUM=0; }
	parse_dump
	SNAP_PV_DIRTY=0
	check_out_path
	recover_stale
	plan_snapshot
	check_space
	show_plan
	confirm "Start the copy?"

	local started
	started="$(date +%s)"
	# before anything on the machine changes: /boot and the ESP read-only (fails here if something is writing to them)
	remount_sources_ro
	[ "$MODE" != live ] || snap_create
	[ "$MODE" = live ] || SRC_DEV="$LV_DEV"
	nbd_prepare
	# /boot and the ESP right after the snapshot, so that kernel files and the root copy belong together
	copy_other_partitions
	remount_rw
	[ "$PLAIN" -eq 1 ] || copy_root
	# the snapshot must still be valid before the copy is trusted and worked on
	if [ "$PLAIN" -eq 0 ] && [ "$MODE" = live ] && [ "$DRY" -eq 0 ] && snap_bad 100; then
		die "the snapshot of $VG/$LV is invalid or full (state $SNAP_ATTR, ${SNAP_PCT}%) after the copy: the copy cannot be trusted. Run again with a bigger --snap-size."
	fi
	check_copies
	# The snapshot (or the read-only LV) is kept until the written file system has been compared with it
	verify_content
	# The source is not needed any more. It must be back in its original state BEFORE the image's LVM metadata exists: the
	# image's VG has the same name, and plain "lvchange -an VG/LV" would find two VGs of that name from then on.
	if [ "$PLAIN" -eq 0 ] && [ "$MODE" = live ]; then
		say "removing the snapshot$([ -n "$SNAP_PV" ] && echo " and the temporary PV")"
		teardown_snapshot
	fi
	restore_lv
	[ "$PLAIN" -eq 1 ] || write_lvm
	finish_image

	if [ "$DRY" -eq 1 ]; then
		say "dry run finished; nothing was changed"
	else
		echo
		say "done in $(($(date +%s) - started)) s: $OUT ($(human "$(stat -c %s "$OUT")") apparent, $(human $(($(du -k "$OUT" | cut -f1) * 1024))) on disk)"
		echo "    $OUT.sha256 and $OUT.manifest.txt written next to it (mode 0600)"
		echo "    Next: boot-check the image in a VM, then import it in neod."
	fi
}

main "$@"
