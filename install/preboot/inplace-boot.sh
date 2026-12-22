#!/bin/sh
# The unlock environment's half of the in-place encryption of a single-SSD host (docs/encrypt-in-place.md). POSIX sh (busybox ash): it runs in
# the initramfs, from scripts/local-top/neo-preboot, before the root file system is mounted:
#
#   sh /neo-preboot/inplace-boot.sh run            mounts the ESP, reads the step record (EFI/neod/inplace.json) and does what the step says
#   sh /neo-preboot/inplace-boot.sh encrypt-run    step 2: the new password on stdin, then fsck, shrink, `cryptsetup reencrypt --init-only`
#
# Step 1, the split (split-requested | split-resizing | split-partitioning): shrink the root file system, shrink the root partition by bootMiB, add a
# `neo-boot` partition after it, copy /boot into it, add its fstab line. Every step looks at the state it finds and goes on from there, so a power cut
# at any point is followed by the same call: the plan (sizes) is made once, at split-requested, and kept in the record. Anything that does not match
# what the record says is a refusal (split-refused + a reason) and the boot goes on normally. (Not "untouched at every moment": between the first
# resize2fs and the end of the copy the file system and the partition table are being changed, and a cut there is repaired by e2fsck on re-entry.)
#
# This script never blocks the boot: every path ends with return 0, and a refusal is only written to the record and the console.
# NEO_PREBOOT_* variables (a fake root and the record's place for the tests) are honoured only with NEO_CONV_TESTING=1.

R=""
if [ "${NEO_CONV_TESTING:-}" = 1 ]; then R="${NEO_PREBOOT_ROOT:-}"; fi
IB_HERE="$(cd "$(dirname "$0")" && pwd)"
IB_IMAGE="$R/neo-preboot"
RUN="$R/run/neo-preboot"
ESP_MNT="$RUN/esp"
BOOT_MNT="$RUN/bootmnt"
ROOT_MNT="$RUN/rootmnt"
JOURNAL_REL="EFI/neod/inplace.json"
SLACK_SECTORS=65536 # 32 MiB
LINUX_GUID=0FC63DAF-8483-4772-8E79-3D69D8477DE4
IB_MOUNTED=""
# the LUKS parameters of every volume neod makes: CONV_LUKS_ARGS of install/tools/state-lock/common.sh (a test keeps the two equal)
LUKS_ARGS="--type luks2 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000"
MAPPER=neo-root

# shellcheck disable=SC1091
. "$IB_HERE/inplace-journal.sh"

ib_log() { echo "neo-preboot: $*" >&2; }
ib_is_dev() { [ -b "$1" ] || { [ "${NEO_CONV_TESTING:-}" = 1 ] && [ -e "$1" ]; }; }

# ib_wait_dev DEV [seconds]: udev may still be working
ib_wait_dev() {
	_t=0
	while [ "$_t" -lt "${2:-60}" ]; do
		if ib_is_dev "$1"; then return 0; fi
		sleep 1
		_t=$((_t + 1))
	done
	ib_is_dev "$1"
}

# ib_mount DEV TARGET [options]: remembered, so that ib_cleanup unmounts what is left
ib_mount() {
	mkdir -p "$2"
	mount -o "${3:-rw,noatime}" "$1" "$2" || return 1
	IB_MOUNTED="$2 $IB_MOUNTED"
}
ib_umount() {
	sync
	umount "$1" || return 1
	_rest=""
	for _m in $IB_MOUNTED; do [ "$_m" = "$1" ] || _rest="$_rest $_m"; done
	IB_MOUNTED="$_rest"
}
ib_cleanup() {
	for _m in $IB_MOUNTED; do
		sync
		umount "$_m" 2>/dev/null || ib_log "could not unmount $_m"
	done
	IB_MOUNTED=""
}

# the record is on the ESP, mounted at $ESP_MNT
ib_j() { printf '%s/%s' "$ESP_MNT" "$JOURNAL_REL"; }
ib_get() { ij_get "$(ib_j)" "$1" 2>/dev/null || true; }
ib_set() { ij_set "$(ib_j)" "$@"; }

ib_refuse() { # reason
	ib_log "the in-place step is refused: $1. The system starts as it was."
	ib_set step "$(ib_refused_step)" reason "$1" || ib_log "the refusal could not be written to the record"
}
ib_refused_step() {
	case "$(ib_get step)" in encrypt-*) echo encrypt-refused ;; *) echo split-refused ;; esac
}

# An armed request (split-requested, encrypt-requested) is only as safe as the check that armed it: the backups were fresh at that moment. After
# IB_MAX_AGE_S it is not run, whatever made the host reboot (a power cut on Thursday for a request of Monday): the reason says to run the command again.
# A step that is under way (split-resizing, encrypt-initializing, ...) is never refused for its age: stopping it halfway would leave the disk worse.
# `at` of the record is in milliseconds. A clock that is more than an hour behind the request cannot be trusted either.
IB_MAX_AGE_S=86400
IB_CLOCK_SKEW_S=3600
# ib_request_fresh: 0, or 1 with the reason in IB_WHY
ib_request_fresh() {
	_at="$(ib_get at)"
	case "$_at" in
	*[!0-9]* | '')
		IB_WHY="the request has no valid time (run the command again)"
		return 1
		;;
	esac
	_now="$(date +%s 2>/dev/null)"
	case "$_now" in
	*[!0-9]* | '')
		IB_WHY="the clock cannot be read, so the age of the request is unknown (run the command again)"
		return 1
		;;
	esac
	_age=$((_now - _at / 1000))
	if [ "$_age" -gt "$IB_MAX_AGE_S" ]; then
		IB_WHY="the request is older than $((IB_MAX_AGE_S / 3600)) hours (run the command again)"
		return 1
	fi
	if [ "$_age" -lt $((0 - IB_CLOCK_SKEW_S)) ]; then
		IB_WHY="the clock of this host is behind the time of the request (run the command again)"
		return 1
	fi
	return 0
}

# ---- the disk, as the kernel and the table say ----

# the name of a partition from its /dev/disk/by-partuuid link: sda2, nvme0n1p2
ib_partname() { basename "$(readlink -f "$1")"; }
ib_sys() { printf '%s/sys/class/block/%s/%s' "$R" "$1" "$2"; }
ib_diskname() { # partname -> disk name (sda2 -> sda, nvme0n1p2 -> nvme0n1)
	_n="$(cat "$(ib_sys "$1" partition)")"
	_d="${1%"$_n"}"
	case "$_d" in
	*[0-9]p) _d="${_d%p}" ;;
	esac
	printf '%s' "$_d"
}
# the size and start in 512-byte sectors, as the running kernel knows them
ib_ksize() { cat "$(ib_sys "$1" size)" 2>/dev/null || echo 0; }
ib_kstart() { cat "$(ib_sys "$1" start)" 2>/dev/null || echo 0; }

# the table of a disk, as sfdisk dumps it: one line per partition
ib_table_line() { # disk-dev partition-dev
	sfdisk -d "$1" 2>/dev/null | grep "^$2 :" | head -n 1
}
ib_line_field() { # line field -> value
	printf '%s' "$1" | sed -n 's/.*[ ,]'"$2"'= *\([^,]*\).*/\1/p' | sed 's/^"//; s/"$//; s/ *$//'
}

# ---------------------------------------------------------------- step 1: the split

ib_split() {
	if [ "$(ib_get step)" = split-requested ] && ! ib_request_fresh; then
		ib_refuse "$IB_WHY"
		return 0
	fi
	_part="$(ib_get partUuid)"
	_fsuuid="$(ib_get fsUuid)"
	_bootmib="$(ib_get bootMiB)"
	case "$_part" in *[!0-9a-f-]* | '') ib_refuse "the record has no valid partUuid"; return 0 ;; esac
	case "$_bootmib" in *[!0-9]* | '') ib_refuse "the record has no valid bootMiB"; return 0 ;; esac
	D="$R/dev/disk/by-partuuid/$_part"
	if ! ib_wait_dev "$D" 60; then ib_refuse "the partition $_part is not there"; return 0; fi
	if [ "$(blkid -s UUID -o value "$D" 2>/dev/null)" != "$_fsuuid" ] || [ "$(blkid -s TYPE -o value "$D" 2>/dev/null)" != ext4 ]; then
		ib_refuse "the partition does not carry the ext4 file system $_fsuuid of the request"
		return 0
	fi
	if grep -q "^$(readlink -f "$D") " "$R/proc/mounts" 2>/dev/null; then ib_refuse "the root partition is mounted"; return 0; fi
	_name="$(ib_partname "$D")"
	_n="$(cat "$(ib_sys "$_name" partition)" 2>/dev/null)"
	_disk="$(ib_diskname "$_name")"
	DISKDEV="$R/dev/$_disk"
	PARTDEV="$R/dev/$_name"
	case "$_n" in *[!0-9]* | '') ib_refuse "the partition number of $_name is unknown"; return 0 ;; esac
	_step="$(ib_get step)"

	# 2. e2fsck (exit code > 1: it could not repair everything: refuse)
	_fsck=-fp
	[ "$_step" = split-requested ] || _fsck=-fy
	e2fsck "$_fsck" "$D"
	_rc=$?
	if [ "$_rc" -gt 1 ]; then ib_refuse "e2fsck found errors it could not repair (exit $_rc)"; return 0; fi

	# the plan, made once from the partition as it is before anything changed
	if [ "$_step" = split-requested ]; then
		_start="$(ib_kstart "$_name")"
		_orig="$(ib_ksize "$_name")"
		_bs="$(tune2fs -l "$D" 2>/dev/null | sed -n 's/^Block size:[[:space:]]*//p' | head -n 1)"
		for _v in "$_bs" "$_start" "$_orig"; do
			case "$_v" in *[!0-9]* | '') ib_refuse "the size of the partition or of the file system cannot be read"; return 0 ;; esac
		done
		_bootsec=$((_bootmib * 2048))
		_oldend=$((_start + _orig))
		_bootstart=$(((_oldend - _bootsec) / 2048 * 2048))
		_rootsec=$((_bootstart - _start))
		_newblocks=$(((_rootsec * 512 - SLACK_SECTORS * 512) / _bs))
		if [ "$_rootsec" -le $((SLACK_SECTORS * 4)) ] || [ "$_newblocks" -le 0 ]; then ib_refuse "the partition is too small for the split"; return 0; fi
		ib_set step split-resizing origSectors "$_orig" bootStart "$_bootstart" rootSectors "$_rootsec" newBlocks "$_newblocks" blockSize "$_bs" ||
			{ ib_refuse "the record could not be written"; return 0; }
		_step=split-resizing
	fi
	_bootstart="$(ib_get bootStart)"
	_rootsec="$(ib_get rootSectors)"
	_newblocks="$(ib_get newBlocks)"
	_orig="$(ib_get origSectors)"
	for _v in "$_bootstart" "$_rootsec" "$_newblocks" "$_orig"; do
		case "$_v" in *[!0-9]* | '') ib_refuse "the record has no valid plan"; return 0 ;; esac
	done
	_start="$(ib_kstart "$_name")"
	_bootsize=$((_start + _orig - _bootstart))

	# 3. the file system
	_blocks="$(tune2fs -l "$D" 2>/dev/null | sed -n 's/^Block count:[[:space:]]*//p' | head -n 1)"
	case "$_blocks" in *[!0-9]* | '') ib_refuse "the block count of the file system cannot be read"; return 0 ;; esac
	if [ "$_blocks" -gt "$_newblocks" ]; then
		ib_log "shrinking the root file system to $_newblocks blocks (several minutes; do not cut the power)"
		if ! resize2fs "$D" "$_newblocks"; then
			e2fsck -fy "$D" >/dev/null 2>&1
			ib_refuse "resize2fs failed"
			return 0
		fi
	fi

	# 4. the partition table: shrink the root partition, add neo-boot behind it
	_bootuuid="$(ib_get bootPartUuid)"
	if [ -z "$_bootuuid" ]; then
		_bootuuid="$(cat "$R/proc/sys/kernel/random/uuid" 2>/dev/null | tr '[:upper:]' '[:lower:]')"
		case "$_bootuuid" in *[!0-9a-f-]* | '') ib_refuse "no UUID could be made for the boot partition"; return 0 ;; esac
	fi
	ib_set step split-partitioning bootPartUuid "$_bootuuid" || { ib_refuse "the record could not be written"; return 0; }
	_line="$(ib_table_line "$DISKDEV" "$PARTDEV")"
	_cursize="$(ib_line_field "$_line" size)"
	case "$_cursize" in *[!0-9]* | '') ib_refuse "the partition table has no entry for $PARTDEV"; return 0 ;; esac
	if [ "$_cursize" -eq "$_orig" ]; then
		_script="$(printf '%s' "$_line" | sed 's/^[^:]*: *//; s/size= *[0-9]*/size='"$_rootsec"'/')"
		if ! printf '%s\n' "$_script" | sfdisk --no-reread --no-tell-kernel -N "$_n" "$DISKDEV"; then
			ib_refuse "sfdisk could not shrink the root partition"
			return 0
		fi
	elif [ "$_cursize" -ne "$_rootsec" ]; then
		ib_refuse "the root partition has the size $_cursize, which is neither the original nor the planned one"
		return 0
	fi
	if ! sfdisk -d "$DISKDEV" 2>/dev/null | grep -qi "uuid=$_bootuuid"; then
		if ! printf 'start=%s, size=%s, type=%s, uuid=%s, name="neo-boot"\n' "$_bootstart" "$_bootsize" "$LINUX_GUID" "$_bootuuid" |
			sfdisk --no-reread --no-tell-kernel --append "$DISKDEV"; then
			ib_refuse "sfdisk could not add the boot partition"
			return 0
		fi
	fi
	# the kernel: partx moves its view of the partitions (the ESP is mounted, so the disk cannot be re-read as a whole)
	partx -u "$DISKDEV" >/dev/null 2>&1
	partx -a "$DISKDEV" >/dev/null 2>&1
	udevadm settle >/dev/null 2>&1
	_t=0
	BOOTNAME=""
	while [ "$_t" -lt 30 ]; do
		for _s in "$R"/sys/class/block/"$_disk"*/start; do
			[ -f "$_s" ] || continue
			_cand="$(basename "$(dirname "$_s")")"
			if [ "$(cat "$_s")" = "$_bootstart" ] && [ "$_cand" != "$_name" ]; then BOOTNAME="$_cand"; fi
		done
		if [ -n "$BOOTNAME" ] && [ "$(ib_ksize "$_name")" = "$_rootsec" ]; then break; fi
		sleep 1
		_t=$((_t + 1))
	done
	if [ "$(ib_ksize "$_name")" != "$_rootsec" ] || [ -z "$BOOTNAME" ] || [ "$(ib_ksize "$BOOTNAME")" != "$_bootsize" ]; then
		ib_log "the table is written, but the kernel does not show the new sizes yet. Reboot once more: the next boot continues from here."
		return 0
	fi
	BOOTDEV="$R/dev/$BOOTNAME"
	if [ "$BOOTDEV" = "$PARTDEV" ] || [ "$BOOTDEV" = "$D" ]; then ib_refuse "the boot partition is the root partition"; return 0; fi
	if ! ib_wait_dev "$BOOTDEV" 30; then ib_refuse "the boot partition $BOOTNAME has no device node"; return 0; fi

	# 5. the new /boot: a file system, and a copy of /boot of the root
	if [ "$(blkid -s TYPE -o value "$BOOTDEV" 2>/dev/null)" != ext4 ] || [ "$(blkid -s LABEL -o value "$BOOTDEV" 2>/dev/null)" != neo-boot ]; then
		wipefs -a "$BOOTDEV" >/dev/null 2>&1
		if ! mkfs.ext4 -q -F -L neo-boot "$BOOTDEV"; then ib_refuse "mkfs.ext4 failed on the boot partition"; return 0; fi
	fi
	if ! ib_mount "$BOOTDEV" "$BOOT_MNT" rw,noatime; then ib_refuse "the new boot partition cannot be mounted"; ib_cleanup; return 0; fi
	if ! ib_mount "$D" "$ROOT_MNT" rw,noatime; then ib_refuse "the root file system cannot be mounted"; ib_cleanup; return 0; fi
	if ! ib_copy_boot; then ib_refuse "the copy of /boot failed"; ib_cleanup; return 0; fi
	_bootfs="$(blkid -s UUID -o value "$BOOTDEV" 2>/dev/null)"
	case "$_bootfs" in *[!0-9a-fA-F-]* | '') ib_refuse "the new boot file system has no UUID"; ib_cleanup; return 0 ;; esac
	if ! ib_fstab "$_bootfs"; then ib_refuse "the fstab line could not be written"; ib_cleanup; return 0; fi
	ib_umount "$BOOT_MNT" && ib_umount "$ROOT_MNT" || { ib_refuse "the file systems could not be unmounted"; ib_cleanup; return 0; }

	# 6. done
	ib_set step split-done bootUuid "$_bootfs" || ib_log "the record could not be advanced to split-done"
	ib_log "/boot has its own partition now ($BOOTNAME, $_bootfs). The system starts."
	return 0
}

# /boot of the root file system into the new partition: every entry but `efi`, then a check of every file
ib_copy_boot() {
	[ -d "$ROOT_MNT/boot" ] || return 1
	for _e in "$ROOT_MNT"/boot/* "$ROOT_MNT"/boot/.[!.]*; do
		[ -e "$_e" ] || [ -L "$_e" ] || continue
		[ "$(basename "$_e")" = efi ] && continue
		cp -a "$_e" "$BOOT_MNT/" || return 1
	done
	mkdir -p "$BOOT_MNT/efi" || return 1
	sync
	for _e in "$ROOT_MNT"/boot/* "$ROOT_MNT"/boot/.[!.]*; do
		[ -e "$_e" ] || [ -L "$_e" ] || continue
		[ "$(basename "$_e")" = efi ] && continue
		[ -L "$_e" ] && continue
		if [ -d "$_e" ]; then
			find "$_e" -type f | while IFS= read -r _f; do
				cmp -s "$_f" "$BOOT_MNT/${_f#"$ROOT_MNT"/boot/}" || exit 1
			done || return 1
		else
			cmp -s "$_e" "$BOOT_MNT/$(basename "$_e")" || return 1
		fi
	done
	return 0
}

# the fstab line of the new /boot, once, written atomically
ib_fstab() { # boot-fs-uuid
	_f="$ROOT_MNT/etc/fstab"
	[ -f "$_f" ] || return 1
	if grep -v '^[[:space:]]*#' "$_f" | grep -q '[[:space:]]/boot[[:space:]]'; then return 0; fi
	cp -p "$_f" "$_f.neo-new" || return 1
	printf 'UUID=%s /boot ext4 defaults,nodev,nosuid,noexec 0 2\n' "$1" >>"$_f.neo-new" || return 1
	sync
	mv -f "$_f.neo-new" "$_f" || return 1
	sync
}

# ---------------------------------------------------------------- step 2: the encryption

# the partition of the record, as a device: sets D, or returns 1 with the reason in IB_WHY
ib_find_root() {
	_part="$(ib_get partUuid)"
	_fsuuid="$(ib_get fsUuid)"
	case "$_part" in *[!0-9a-f-]* | '') IB_WHY="the record has no valid partUuid"; return 1 ;; esac
	D="$R/dev/disk/by-partuuid/$_part"
	if ! ib_wait_dev "$D" 60; then IB_WHY="the partition $_part is not there"; return 1; fi
	if grep -q "^$(readlink -f "$D") " "$R/proc/mounts" 2>/dev/null; then IB_WHY="the root partition is mounted"; return 1; fi
	return 0
}
# 0: LUKS, 1: not LUKS, 2: cannot tell
ib_luks_state() {
	cryptsetup isLuks -- "$1" >/dev/null 2>&1
	case "$?" in 0) return 0 ;; 1) return 1 ;; *) return 2 ;; esac
}
ib_is_plain_ext4() { # a plain ext4 with the file system of the request
	[ "$(blkid -s UUID -o value "$D" 2>/dev/null)" = "$_fsuuid" ] && [ "$(blkid -s TYPE -o value "$D" 2>/dev/null)" = ext4 ]
}

# Before the unlock program starts: the record says what this boot is. A LUKS partition is the normal unlock (a cut after `--init-only` leaves one:
# the record moves on to encrypt-running). A plain ext4 with the file system of the request waits for its password: the unlock program is told by the
# file /run/neo-preboot/mode. Anything else changes nothing.
ib_encrypt_prepare() {
	_step="$(ib_get step)"
	if ! ib_find_root; then ib_refuse "$IB_WHY"; return 0; fi
	ib_luks_state "$D"
	case "$?" in
	0)
		if [ "$_step" = encrypt-initializing ]; then ib_set step encrypt-running || ib_log "the record could not be advanced to encrypt-running"; fi
		return 0
		;;
	2)
		ib_log "cryptsetup cannot tell whether the partition is LUKS: no in-place step this boot"
		return 0
		;;
	esac
	case "$_step" in
	encrypt-requested | encrypt-initializing) ;;
	*)
		ib_log "the partition is not LUKS but the record says $_step: nothing is done (restore the header, or see docs/encrypt-in-place.md)"
		return 0
		;;
	esac
	if ! ib_is_plain_ext4; then ib_refuse "the partition does not carry the ext4 file system $_fsuuid of the request"; return 0; fi
	if [ "$_step" = encrypt-requested ] && ! ib_request_fresh; then ib_refuse "$IB_WHY"; return 0; fi
	# The hash of the one-time code, for the opener (the page and the ssh menu ask for the code, the console does not). Written before the mode file, so
	# that a mode never exists without it. A record without a valid hash leaves no file: the opener then refuses the page and ssh (fail closed).
	rm -f "$RUN/code.hash"
	_ch="$(ib_get codeHash)"
	_chex="${_ch#sha256:}"
	(
		umask 077
		case "$_ch:${#_chex}" in
		sha256:*:64)
			case "$_chex" in
			*[!0-9a-f]*) ;;
			*) printf '%s\n' "$_ch" >"$RUN/code.hash" ;;
			esac
			;;
		esac
		printf 'set-password\n' >"$RUN/mode"
	)
	[ -f "$RUN/code.hash" ] || ib_log "the request has no valid one-time code: only the console can set the password (run the command again to make a new request)"
	ib_log "this disk waits for its new password (the console asks for it; the unlock page and ssh -p 2222 ask for the one-time code too)"
	return 0
}

# The exit codes of `encrypt-run` (apps/server/src/preboot/system.ts maps them): 0, the volume is encrypted and active; 1, the partition is LUKS already
# or cryptsetup cannot tell, so the unlock program starts again and takes the normal unlock path; anything else (3: refused), the disk is plain and the
# boot goes on plain. A failure that asking for the password again cannot fix is a refusal written to the record: it never makes the host ask again
# and again (docs/encrypt-in-place.md).
IB_EXIT_LUKS=1
IB_EXIT_REFUSED=3

# ib_encrypt_refuse REASON: the reason goes to the record (encrypt-refused) and to the console, the password is dropped, the boot goes on plain
ib_encrypt_refuse() {
	_pw=""
	rm -f "$RUN/code.hash"
	ib_refuse "$1"
	ib_cleanup
	return "$IB_EXIT_REFUSED"
}

# The password is the only line on stdin; it goes to cryptsetup's stdin and nowhere else (no argv, no environment, no log). Ends 0 only when the
# volume is encrypted and active as /dev/mapper/neo-root, with the password kept for `--resume-only` in /run/neo-preboot/resume.key (0600, tmpfs: the
# one place a password is kept, docs/encrypt-in-place.md).
ib_encrypt_run() {
	IFS= read -r _pw || _pw=""
	if [ -z "$_pw" ]; then
		ib_log "no password was given: the system starts as it was"
		return "$IB_EXIT_REFUSED"
	fi
	mkdir -p "$RUN"
	chmod 0700 "$RUN"
	if ! ib_mount_esp; then
		_pw=""
		ib_log "the ESP cannot be mounted: the system starts as it was"
		return "$IB_EXIT_REFUSED"
	fi
	ij_recover "$(ib_j)"
	_step="$(ib_get step)"
	case "$_step" in
	encrypt-requested | encrypt-initializing) ;;
	*)
		_pw=""
		ib_log "the record says $_step: the encryption is not asked for; the system starts as it was"
		ib_cleanup
		return "$IB_EXIT_REFUSED"
		;;
	esac
	# a request that waited too long does not run (the wait at the prompt may have been days)
	if [ "$_step" = encrypt-requested ] && ! ib_request_fresh; then
		ib_encrypt_refuse "$IB_WHY"
		return $?
	fi
	if ! ib_find_root; then
		ib_encrypt_refuse "$IB_WHY"
		return $?
	fi
	ib_luks_state "$D"
	_ls=$?
	if [ "$_ls" != 1 ]; then
		_pw=""
		ib_log "the partition is LUKS already or cannot be read: nothing is done here, the normal unlock follows"
		ib_cleanup
		return "$IB_EXIT_LUKS"
	fi
	if ! ib_is_plain_ext4; then
		ib_encrypt_refuse "the partition does not carry the ext4 file system $_fsuuid of the request"
		return $?
	fi
	# the file system must be clean, and at most 32 MiB smaller than the partition (the header and the parked data go there). A re-entry (the record
	# says encrypt-initializing) may follow a cut shrink, which `e2fsck -fp` does not repair: it repairs with -fy, as the split does.
	_fsck=-fp
	[ "$_step" = encrypt-requested ] || _fsck=-fy
	e2fsck "$_fsck" "$D"
	_rc=$?
	if [ "$_rc" -gt 1 ]; then
		ib_encrypt_refuse "e2fsck found errors it could not repair (exit $_rc)"
		return $?
	fi
	_name="$(ib_partname "$D")"
	_bs="$(tune2fs -l "$D" 2>/dev/null | sed -n 's/^Block size:[[:space:]]*//p' | head -n 1)"
	_blocks="$(tune2fs -l "$D" 2>/dev/null | sed -n 's/^Block count:[[:space:]]*//p' | head -n 1)"
	_sectors="$(ib_ksize "$_name")"
	for _v in "$_bs" "$_blocks" "$_sectors"; do
		case "$_v" in
		*[!0-9]* | '' | 0)
			ib_encrypt_refuse "the size of the partition or of the file system cannot be read"
			return $?
			;;
		esac
	done
	_target=$(((_sectors * 512 - SLACK_SECTORS * 512) / _bs))
	# from here on the file system may be cut in the middle of a shrink: the record says so, so that the next entry repairs with -fy
	if ! ib_set step encrypt-initializing; then
		ib_encrypt_refuse "the record could not be written"
		return $?
	fi
	if [ "$_blocks" -gt "$_target" ]; then
		ib_log "shrinking the root file system to $_target blocks first (several minutes; do not cut the power)"
		if ! resize2fs "$D" "$_target"; then
			e2fsck -fy "$D" >/dev/null 2>&1
			ib_encrypt_refuse "resize2fs failed: nothing was encrypted"
			return $?
		fi
	fi
	# shellcheck disable=SC2086 # LUKS_ARGS is a list of words
	if ! printf '%s' "$_pw" | cryptsetup reencrypt --encrypt $LUKS_ARGS --init-only --reduce-device-size 32m --key-file=- "$D" "$MAPPER"; then
		ib_luks_state "$D"
		_ls=$?
		if [ "$_ls" = 0 ]; then
			# the header is there although cryptsetup said no: the volume is LUKS and the unlock program starts again at once. The record moves on to
			# encrypt-running now, as on the success path: left at encrypt-initializing, the background unit would find no pass to run and fail every
			# 30 seconds until the next boot
			_pw=""
			ib_log "cryptsetup reported an error, but the partition carries a LUKS header: the normal unlock follows"
			ib_set step encrypt-running || ib_log "the record could not be advanced to encrypt-running (the next boot does it)"
			ib_cleanup
			return "$IB_EXIT_LUKS"
		fi
		ib_encrypt_refuse "cryptsetup could not start the encryption (the disk is still plain)"
		return $?
	fi
	ib_set step encrypt-running || ib_log "the record could not be advanced to encrypt-running (the next boot does it)"
	# O9: the password for `cryptsetup reencrypt --resume-only --key-file`, until the pass has ended
	(
		umask 077
		printf '%s' "$_pw" >"$RUN/resume.key"
	)
	chmod 0600 "$RUN/resume.key"
	_pw=""
	rm -f "$RUN/code.hash"
	ib_cleanup
	ib_log "the disk is encrypted from here on; the rest of it is encrypted in the background after the start"
	return 0
}

# ---------------------------------------------------------------- run

# the ESP of inplace.env at $ESP_MNT; returns 1 (with a line on the console) when it cannot be mounted
ib_mount_esp() {
	_env="$IB_IMAGE/inplace.env"
	[ -f "$_env" ] || return 1
	_esp="$(sed -n 's/^ESP_PARTUUID=//p' "$_env" | head -n 1)"
	case "$_esp" in *[!0-9a-f-]* | '') ib_log "inplace.env has no valid ESP"; return 1 ;; esac
	_dev="$R/dev/disk/by-partuuid/$_esp"
	if ! ib_wait_dev "$_dev" 60; then ib_log "the ESP is not there"; return 1; fi
	ib_mount "$_dev" "$ESP_MNT" rw,noatime,nodev,nosuid,noexec
}

ib_run() {
	[ -f "$IB_IMAGE/inplace.env" ] || return 0
	mkdir -p "$RUN"
	chmod 0700 "$RUN"
	if ! ib_mount_esp; then ib_log "no in-place step this boot"; return 0; fi
	ij_recover "$(ib_j)"
	case "$(ib_get step)" in
	split-requested | split-resizing | split-partitioning) ib_split ;;
	encrypt-requested | encrypt-initializing | encrypt-running) ib_encrypt_prepare ;;
	esac
	ib_cleanup
	return 0
}

case "${1:-}" in
run) ib_run ;;
encrypt-run) ib_encrypt_run ;;
"") : ;; # sourced by a test
*)
	echo "usage: inplace-boot.sh run | encrypt-run" >&2
	exit 2
	;;
esac
