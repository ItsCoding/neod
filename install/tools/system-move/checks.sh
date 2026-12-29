#!/usr/bin/env bash
# shellcheck disable=SC2034
# The read-only pre-flight of the system move: `move.sh check` runs it, and `prepare`, `copy` and `cutover` run it again as their first step. It prints
# `ok:`, `note:` and `problem:` lines and a summary; it returns 1 when there is a problem. It writes nothing to any disk or to the host. Sourced.

MOVE_PROBLEMS=0
MOVE_TO_PREPARED=0
chk_ok() { printf 'ok: %s\n' "$*"; }
chk_note() { printf 'note: %s\n' "$*"; }
chk_problem() {
	printf 'problem: %s\n' "$*"
	MOVE_PROBLEMS=$((MOVE_PROBLEMS + 1))
}

# 1. the disks
chk_disks() { # from to mode
	local from="$1" to="$2" what dev type serial root_src root_disk efi_src efi_disk pttype rtype fstype
	for what in from to; do
		if [ "$what" = from ]; then dev="$from"; else dev="$to"; fi
		if ! conv_device_name_ok "$dev"; then
			chk_problem "--$what $dev is not the name of a Linux disk such as /dev/sda or /dev/nvme0n1"
			continue
		fi
		type="$(conv_lsfield TYPE "$dev")"
		if [ "$type" != disk ]; then
			chk_problem "--$what $dev is not a whole disk (lsblk says: ${type:-nothing})"
			continue
		fi
		serial="$(conv_lsfield SERIAL "$dev")"
		if [ -z "$serial" ]; then
			chk_problem "--$what $dev reports no serial: the move cannot tell it apart from another disk"
		else
			chk_ok "--$what $dev is a disk with the serial $serial"
		fi
	done
	[ "$from" != "$to" ] || chk_problem "--from and --to are the same disk"
	root_src="$(findmnt -no SOURCE / 2>/dev/null | head -n 1 || true)"
	if [ -z "$root_src" ]; then
		chk_problem "cannot tell which device / is on"
	else
		root_disk="$(conv_parent_disk "$root_src")"
		rtype="$(conv_lsfield TYPE "$root_src")"
		fstype="$(findmnt -no FSTYPE / 2>/dev/null | head -n 1 || true)"
		if [ "$root_disk" != "$from" ]; then
			chk_problem "/ is on $root_src of $root_disk, not on a partition of --from $from"
		elif [ "$rtype" != part ] || ! conv_device_name_ok "$root_src"; then
			# the name too: lsblk says `part` for a partition of a RAID array (/dev/md0p1), whose members may all sit on one disk
			chk_problem "/ is on $root_src (${rtype:-unknown}), not on a plain partition (no LVM, RAID or encryption)"
		elif [ "$fstype" != ext4 ]; then
			chk_problem "/ is ${fstype:-unknown}, not ext4"
		else
			chk_ok "/ is ext4 on the partition $root_src of $from"
		fi
		pttype="$(conv_lsfield PTTYPE "$from")"
		[ "$pttype" = gpt ] || chk_problem "$from has a ${pttype:-unknown} partition table; only GPT is supported"
	fi
	efi_src="$(findmnt -no SOURCE /boot/efi 2>/dev/null | head -n 1 || true)"
	if [ -z "$efi_src" ]; then
		chk_problem "/boot/efi is not mounted: the move needs the host's EFI system partition there"
	else
		efi_disk="$(conv_parent_disk "$efi_src")"
		if [ "$efi_disk" != "$from" ] || ! conv_device_name_ok "$efi_src"; then
			chk_problem "/boot/efi is on $efi_src of $efi_disk, not on a plain partition of --from $from"
		fi
	fi
	# the new disk is used by nothing
	local why
	while IFS= read -r why; do
		[ -z "$why" ] || chk_problem "$why"
	done <<<"$(move_disk_in_use "$to")"
}

# Why <disk> must not be written now, a line per reason; nothing when it is free. Asked by the checks and again right before the first write: the
# questions of prepare lie in between, and can stay open for long.
move_disk_in_use() { # disk
	local disk="$1" root_src types
	root_src="$(findmnt -no SOURCE / 2>/dev/null | head -n 1 || true)"
	if [ -n "$root_src" ] && [ "$(conv_parent_disk "$root_src")" = "$disk" ]; then echo "$disk is the disk the system runs from"; fi
	if conv_device_mounted "$disk"; then echo "$disk or one of its partitions is mounted"; fi
	if [ -f "$(mp /proc/swaps)" ] && grep -q "^$disk" "$(mp /proc/swaps)"; then echo "$disk is used as swap"; fi
	types="$(lsblk -nro TYPE "$disk" 2>/dev/null | tr -d ' ' | awk 'NF && $1 != "disk" && $1 != "part"' || true)"
	[ -z "$types" ] || echo "something holds $disk (a device-mapper or RAID device on it: $(printf '%s' "$types" | tr '\n' ' '))"
	if grep -qx LVM2_member <<<"$(lsblk -nro FSTYPE "$disk" 2>/dev/null || true)"; then echo "$disk or one of its partitions belongs to LVM"; fi
	if [ -n "$(move_data_disk_on "$disk")" ]; then
		echo "$disk is a data disk of neod ($(move_data_disk_on "$disk")), also while it is stopped: the system never moves onto it. Take it out of neod first (sudo neo disks list), or use another disk"
	fi
}

# The folder of the data disk of neod that is on <disk>, by the ids that neod wrote into its units: also one that is stopped or was not connected since
# the start. Nothing when there is none.
move_data_disk_on() { # disk
	local ids n unit id dir
	dir="$(mp /etc/systemd/system)"
	ids=" $(lsblk -nro UUID "$1" 2>/dev/null | tr -d ' ' | tr 'A-F' 'a-f' | tr '\n' ' ' || true) "
	for n in 1 2 3 4 5 6 7 8; do
		unit="$dir/srv-disks-disk$n.mount"
		[ -f "$unit" ] || continue
		while read -r id; do
			[ -n "$id" ] || continue
			case "$ids" in *" $id "*)
				echo "/srv/disks/disk$n"
				return 0
				;;
			esac
		done <<<"$(sed -nE 's,^(What=/dev/disk/by-uuid/|What=UUID=|# file system |# encrypted volume )([^[:space:]]+)[[:space:]]*$,\2,p' "$unit" | tr 'A-F' 'a-f')"
	done
}

# The PARTUUIDs of the new partitions that prepare wrote down: the preboot config (encrypted) and the identity of the disk name them, and an empty one (lsblk
# without udev) would only be seen in the downtime.
chk_layout_ids() {
	local f key v bad=""
	f="$(move_run_dir)/layout.env"
	[ -f "$f" ] || return 0
	for key in ESP_PARTUUID BOOT_PARTUUID ROOT_PARTUUID; do
		v="$(conv_env_get "$f" "$key")"
		[[ "$v" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || bad="$bad $key"
	done
	if [ -n "$bad" ]; then
		chk_problem "$f holds no valid partition UUID for:$bad (lsblk did not report it when prepare ran). Run prepare --redo"
	else
		chk_ok "the partition UUIDs of the new disk are in the layout"
	fi
}

# 2. the new disk is empty, or it is the one an earlier run prepared
chk_target_state() { # from to mode for
	local from="$1" to="$2" for="$4" rec rc=0 out out_ls type pttype nparts name label labels_ok=1
	rec="$(mp "$MOVE_RECORD")"
	MOVE_TO_PREPARED=0
	conv_device_name_ok "$to" || return 0
	out="$(blkid -p -o export -- "$to" 2>/dev/null)" || rc=$?
	# 0: a signature was found; 2: the probe ran and found nothing (an empty disk). Anything else (a probe that failed, a device that cannot be read) is no
	# proof that the disk is empty, and the next step is a wipe.
	case "$rc" in
	0 | 2) ;;
	*)
		chk_problem "blkid could not probe $to (exit $rc): the move cannot tell whether it is empty, and prepare writes to it; nothing will be written until the probe works"
		return 0
		;;
	esac
	# no pipes into a reader that stops early (here and below): under pipefail that fails the writer, and "found" reads as "not found"
	type="$(awk -F= '$1 == "TYPE" { print $2; exit }' <<<"$out")"
	pttype="$(awk -F= '$1 == "PTTYPE" { print $2; exit }' <<<"$out")"
	# a lsblk that fails does not say "no partitions" either
	if ! out_ls="$(lsblk -nro NAME "$to" 2>/dev/null)"; then
		chk_problem "lsblk could not list the partitions of $to: the move cannot tell whether it is empty, and prepare writes to it; nothing will be written until it works"
		return 0
	fi
	nparts="$(printf '%s' "$out_ls" | grep -c '' || true)"
	case "$for" in
	copy | cutover)
		if [ -f "$rec" ] && [ "$(move_record_get "$rec" role || true)" = source ] && move_disk_matches "$to" "$rec" target && move_disk_matches "$from" "$rec" source; then
			chk_ok "the disks are the ones of the record (serial and table id)"
			MOVE_TO_PREPARED=1
			chk_layout_ids
		else
			chk_problem "the disks are not the ones of the record $MOVE_RECORD (or there is no record): run prepare first"
		fi
		return 0
		;;
	esac
	if [ -z "$type" ] && [ -z "$pttype" ] && [ "${nparts:-0}" -le 1 ]; then
		if [ -f "$rec" ] && move_disk_matches "$to" "$rec" target pre; then
			chk_note "an earlier run was cut before the partition table: the new disk is empty and the record names it; prepare goes on"
			MOVE_TO_PREPARED=2
		else
			chk_ok "the new disk $to is empty (no partition table, no file system)"
		fi
		return 0
	fi
	# something is on it: only our own earlier run, named by the record, may be redone
	if [ -f "$rec" ] && move_disk_matches "$to" "$rec" target pre; then
		while read -r name; do
			[ -n "$name" ] || continue
			[ "$name" != "$(basename "$to")" ] || continue
			label="$(conv_lsfield PARTLABEL "/dev/$name")"
			case "$label" in neo-efi | neo-boot | neo-root) ;; *) labels_ok=0 ;; esac
		done < <(lsblk -nro NAME "$to" 2>/dev/null || true)
		if [ "$labels_ok" = 1 ]; then
			chk_note "an earlier run prepared this disk (the record names it): prepare --redo makes it again"
			MOVE_TO_PREPARED=1
			return 0
		fi
	fi
	chk_problem "the new disk $to holds data (${pttype:+a $pttype partition table}${type:+ ${type} signature}${nparts:+, $((nparts - 1)) partition(s)}); nothing will be written to it"
}

# 3. UEFI and the firmware boot entries
chk_uefi() {
	local out cur line guid esp_src esp_guid
	if [ ! -d "$(mp /sys/firmware/efi)" ]; then
		chk_problem "this system did not boot with UEFI (no /sys/firmware/efi): the move builds a UEFI boot chain"
		return 0
	fi
	if ! out="$(efibootmgr -v 2>&1)"; then
		chk_problem "efibootmgr -v does not work here ($(printf '%s' "$out" | head -n 1))"
		return 0
	fi
	cur="$(printf '%s\n' "$out" | sed -n 's/^BootCurrent: *//p' | head -n 1)"
	if [ -z "$cur" ]; then
		chk_problem "efibootmgr names no BootCurrent: cannot tell which entry boots this disk"
		return 0
	fi
	line="$(printf '%s\n' "$out" | grep -E "^Boot${cur}[* ]" | head -n 1 || true)"
	guid="$(printf '%s\n' "$line" | sed -n 's/.*HD([0-9]*,GPT,\([0-9a-fA-F-]*\),.*/\1/p' | tr 'A-F' 'a-f')"
	esp_src="$(findmnt -no SOURCE /boot/efi 2>/dev/null | head -n 1 || true)"
	esp_guid="$(conv_lsfield PARTUUID "$esp_src" | tr 'A-F' 'a-f')"
	if [ -z "$guid" ] || [ -z "$esp_guid" ] || [ "$guid" != "$esp_guid" ]; then
		chk_problem "the entry that booted this system (Boot$cur) does not point to the ESP of --from: cannot tell which entry boots this disk"
	else
		chk_ok "this system booted from the entry Boot$cur on the ESP of the old disk"
	fi
	printf '%s\n' "$out" | grep -E '^Boot[0-9A-Fa-f]{4}' | while IFS= read -r line; do chk_note "boot entry: $line"; done
	if grep -q 'Windows Boot Manager' <<<"$out"; then
		chk_note "the entry Windows Boot Manager is left alone"
	fi
}

# 4. Secure Boot
chk_secure_boot() {
	local out pkg
	out="$(mokutil --sb-state 2>&1 || true)"
	[ -z "$out" ] || chk_note "Secure Boot: $(printf '%s' "$out" | head -n 1)"
	case "$out" in
	*[Ee]nabled*)
		for pkg in shim-signed grub-efi-amd64-signed; do
			dpkg-query -W "$pkg" >/dev/null 2>&1 || chk_problem "Secure Boot is on and $pkg is not installed: the new disk could not boot"
		done
		;;
	esac
}

# 5. the tools
chk_tools() { # mode
	local t
	# every tool the move runs after its first write: a missing one is found here and not in the middle of a write or of the downtime
	for t in sfdisk blkid wipefs mkfs.ext4 rsync efibootmgr grub-install update-grub update-initramfs lsinitramfs chroot lsblk findmnt mountpoint \
		mount umount dd sync partprobe udevadm blkdiscard openssl od shred mkswap fallocate; do
		command -v "$t" >/dev/null 2>&1 || chk_problem "$t is missing"
	done
	# the manifest of the verify needs the extended attributes (package attr); manifest.sh skips them only under the tests' switch
	if [ "${NEO_CONV_TESTING:-}" != 1 ]; then
		command -v getfattr >/dev/null 2>&1 || chk_problem "getfattr is missing: apt install attr (the verify of the copy records the extended attributes)"
	fi
	command -v mkfs.vfat >/dev/null 2>&1 || chk_problem "mkfs.vfat is missing: apt install dosfstools"
	command -v smartctl >/dev/null 2>&1 || chk_problem "smartctl is missing: apt install smartmontools"
	if [ "$1" = encrypted ]; then
		command -v cryptsetup >/dev/null 2>&1 || chk_problem "cryptsetup is missing: apt install cryptsetup-bin"
		command -v neo-preboot >/dev/null 2>&1 || chk_problem "neo-preboot is missing: the release of this host does not carry the unlock environment"
	fi
	[ "$MOVE_PROBLEMS" -gt 0 ] || chk_ok "the tools are there"
}

# 6. the boot and swap settings of the old system
chk_boot_settings() {
	local mods f v fstab bad swaps resume
	mods=""
	# the last assignment wins: initramfs.conf, then conf.d in name order
	for f in "$(mp /etc/initramfs-tools/initramfs.conf)" "$(mp /etc/initramfs-tools/conf.d)"/*; do
		[ -f "$f" ] || continue
		v="$(sed -n 's/^MODULES=//p' "$f" | tail -n 1 | tr -d "\"' ")"
		[ -z "$v" ] || mods="$v"
	done
	if [ -n "$mods" ] && [ "$mods" != most ]; then
		chk_problem "the initramfs is built with MODULES=$mods: an image of the new disk would lack the driver of its controller (set MODULES=most)"
	else
		chk_ok "the initramfs takes every module (MODULES=most)"
	fi
	fstab="$(mp /etc/fstab)"
	if [ -f "$fstab" ]; then
		bad="$(awk '$1 !~ /^#/ && $1 ~ /^\/dev\/(sd|nvme|vd|xvd|mmcblk)/ { print $1 }' "$fstab" | tr '\n' ' ')"
		[ -z "$bad" ] || chk_problem "/etc/fstab names a disk by its device name ($bad): the new disk has other names; use UUID="
		swaps="$(conv_swap_problems "$fstab")"
		[ -z "$swaps" ] || chk_problem "$swaps"
	fi
	if [ -f "$(mp /etc/default/grub)" ]; then
		resume="$(grep -E '^[^#]*resume=' "$(mp /etc/default/grub)" || true)"
		case "$resume" in *"resume=/dev/"* | *"resume=UUID="* | *"resume=PARTUUID="*)
			chk_problem "/etc/default/grub has a resume= setting ($(printf '%s' "$resume" | head -n 1)): hibernation does not move; remove it"
			;;
		esac
	fi
	# the new disk gets a grub.cfg made the same way: a system whose kernel lines say root=PARTUUID= (a Debian cloud image) would have the copy name the OLD root,
	# and the cut-over refuses that only after the copy ("grub.cfg does not name the new root"), in the downtime. Found by the QEMU proof P1.
	if [ -f "$(mp /boot/grub/grub.cfg)" ] && grep -Eq '^[[:space:]]*linux[[:space:]].* root=PARTUUID=' "$(mp /boot/grub/grub.cfg)"; then
		chk_problem "/boot/grub/grub.cfg names the root by PARTUUID (root=PARTUUID=): the new disk's one would name this disk's partition; set GRUB_DISABLE_LINUX_PARTUUID=true in /etc/default/grub and run update-grub"
	fi
	if [ -f "$(mp /etc/initramfs-tools/conf.d/resume)" ] && grep -Eq '^RESUME=' "$(mp /etc/initramfs-tools/conf.d/resume)"; then
		chk_note "/etc/initramfs-tools/conf.d/resume names a RESUME device: the cut-over sets it to none on the new disk"
	fi
}

# Whether a partition or file system of this host has that id. <UUID|PARTUUID|LABEL|PARTLABEL> <value>. (No grep -q: it would end the pipe early, and
# pipefail would call that a no.)
chk_id_here() {
	lsblk -nro "$1" 2>/dev/null | tr -d ' ' | case "$1" in UUID | PARTUUID) tr 'A-F' 'a-f' ;; *) cat ;; esac | grep -Fx -- "$2" >/dev/null
}

# 6b. what /etc/fstab names. The cut-over rewrites the lines of / and /boot/efi (UUID= of the old root and ESP, each exactly once) and /boot; every other
# line goes over unchanged. So a line that names a partition of --from in another way, or by a UUID, label or id of a partition that is not mounted now
# (chk_other_mounts sees only mounted ones), would make the new system wait for the old disk, and a / or /boot/efi line in another form stops the
# cut-over in the middle of the downtime. Both are found here. So are lines for the new disk, whose partitions the move replaces, and for an id that no
# disk here has, as a disk leaves behind that was emptied for the move: without nofail the start waits for it, ends in emergency mode, and that on
# the new system and on this one, which is the way back.
chk_fstab_references() { # from to
	local from="$1" to="$2" opts value here soft on_new="" lost="" new_uuids new_partuuids new_labels new_partlabels new_serial
	local fstab old_root old_esp err uuids partuuids labels partlabels serial ref mpnt type bad="" low real
	fstab="$(mp /etc/fstab)"
	[ -f "$fstab" ] || return 0
	old_root="$(findmnt -no UUID / 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
	old_esp="$(findmnt -no UUID /boot/efi 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
	if [ -z "$old_root" ] || [ -z "$old_esp" ]; then
		chk_problem "cannot read the UUIDs of / and /boot/efi: the cut-over rewrites /etc/fstab by them"
		return 0
	fi
	if err="$(move_fstab_rewritten "$fstab" "$old_root" 00000000-0000-4000-8000-000000000000 "$old_esp" AAAA-0000 00000000-0000-4000-8000-000000000001 2>&1 >/dev/null)"; then
		chk_ok "/etc/fstab names / and /boot/efi by the UUID of the old root and ESP, once each: the cut-over can rewrite it"
	else
		chk_problem "/etc/fstab cannot be rewritten for the new disk: $(printf '%s' "$err" | tr '\n' ' ')(use UUID= for / and /boot/efi, once each)"
	fi
	uuids=" $(lsblk -nro UUID "$from" 2>/dev/null | tr -d ' ' | tr 'A-F' 'a-f' | tr '\n' ' ') "
	partuuids=" $(lsblk -nro PARTUUID "$from" 2>/dev/null | tr -d ' ' | tr 'A-F' 'a-f' | tr '\n' ' ') "
	labels=" $(lsblk -nro LABEL "$from" 2>/dev/null | tr -d ' ' | tr '\n' ' ') "
	partlabels=" $(lsblk -nro PARTLABEL "$from" 2>/dev/null | tr -d ' ' | tr '\n' ' ') "
	serial="$(conv_lsfield SERIAL "$from")"
	new_uuids=" $(lsblk -nro UUID "$to" 2>/dev/null | tr -d ' ' | tr 'A-F' 'a-f' | tr '\n' ' ') "
	new_partuuids=" $(lsblk -nro PARTUUID "$to" 2>/dev/null | tr -d ' ' | tr 'A-F' 'a-f' | tr '\n' ' ') "
	new_labels=" $(lsblk -nro LABEL "$to" 2>/dev/null | tr -d ' ' | tr '\n' ' ') "
	new_partlabels=" $(lsblk -nro PARTLABEL "$to" 2>/dev/null | tr -d ' ' | tr '\n' ' ') "
	new_serial="$(conv_lsfield SERIAL "$to")"
	while read -r ref mpnt type opts _; do
		case "$ref" in '' | '#'*) continue ;; esac
		case "$mpnt" in / | /boot | /boot/efi) continue ;; esac
		ref="${ref//\"/}"
		# a swap partition is the business of conv_swap_problems
		[ "$type" != swap ] || continue
		low="$(printf '%s' "${ref#*=}" | tr 'A-F' 'a-f')"
		case "$ref" in
		UUID=*) case "$uuids" in *" $low "*) bad="$bad $mpnt ($ref)" ;; esac ;;
		PARTUUID=*) case "$partuuids" in *" $low "*) bad="$bad $mpnt ($ref)" ;; esac ;;
		LABEL=*) case "$labels" in *" ${ref#LABEL=} "*) bad="$bad $mpnt ($ref)" ;; esac ;;
		PARTLABEL=*) case "$partlabels" in *" ${ref#PARTLABEL=} "*) bad="$bad $mpnt ($ref)" ;; esac ;;
		/dev/disk/by-*)
			real="$(readlink -f -- "$(mp "$ref")" 2>/dev/null || true)"
			if [ -n "$real" ] && [ "$(conv_parent_disk "$real")" = "$from" ]; then
				bad="$bad $mpnt ($ref)"
			elif [ -n "$serial" ] && [[ "$ref" == *"$serial"* ]]; then
				bad="$bad $mpnt ($ref)"
			elif { [ -n "$real" ] && [ "$(conv_parent_disk "$real")" = "$to" ]; } || { [ -n "$new_serial" ] && [[ "$ref" == *"$new_serial"* ]]; }; then
				on_new="$on_new $mpnt ($ref)"
				continue
			fi
			;;
		esac
		case "$bad" in *" $mpnt ($ref)") continue ;; esac
		# fstab writes a space as \040, lsblk as \x20
		value="${ref#*=}"
		value="${value//\\040/\\x20}"
		here=1
		case "$ref" in
		UUID=*) case "$new_uuids" in *" $low "*) here=new ;; *) chk_id_here UUID "$low" || here=0 ;; esac ;;
		PARTUUID=*) case "$new_partuuids" in *" $low "*) here=new ;; *) chk_id_here PARTUUID "$low" || here=0 ;; esac ;;
		LABEL=*) case "$new_labels" in *" $value "*) here=new ;; *) chk_id_here LABEL "$value" || here=0 ;; esac ;;
		PARTLABEL=*) case "$new_partlabels" in *" $value "*) here=new ;; *) chk_id_here PARTLABEL "$value" || here=0 ;; esac ;;
		/dev/*) [ -e "$(mp "$ref")" ] || here=0 ;;
		esac
		soft=0
		case ",$opts," in *,nofail,* | *,noauto,* | *,x-systemd.automount,*) soft=1 ;; esac
		if [ "$here" = new ]; then
			on_new="$on_new $mpnt ($ref)"
		elif [ "$here" = 0 ] && [ "$soft" = 0 ]; then
			lost="$lost $mpnt ($ref)"
		fi
	done <"$fstab"
	if [ -n "$bad" ]; then
		chk_problem "/etc/fstab has lines for partitions of the old disk $from that the new system must not wait for:$bad. Move that data onto the root file system and remove the lines first"
	fi
	if [ -n "$on_new" ]; then
		chk_problem "/etc/fstab has lines for the new disk $to:$on_new. The move replaces what is on that disk. Unmount it, take the lines out of /etc/fstab, run systemctl daemon-reload and restart this server once"
	fi
	if [ -n "$lost" ]; then
		chk_problem "/etc/fstab has lines for a disk that is not here:$lost. A start waits for it and ends in emergency mode, on the new system and on this one. Take the lines out of /etc/fstab (or add nofail to their options), run systemctl daemon-reload and restart this server once"
	fi
}

# 7. SMART
chk_smart() { # from to self-test
	local d out label hours wear
	command -v smartctl >/dev/null 2>&1 || return 0
	for d in "$1" "$2"; do
		if [ "$d" = "$1" ]; then label="old disk"; else label="new disk"; fi
		conv_device_name_ok "$d" || continue
		out="$(smartctl -H -A -j "$d" 2>/dev/null || true)"
		if ! grep -Eq '"passed"[[:space:]]*:[[:space:]]*true' <<<"$out"; then
			chk_problem "smartctl does not report health PASSED for the $label $d"
			continue
		fi
		hours="$(printf '%s' "$out" | sed -n 's/.*"power_on_time"[[:space:]]*:[[:space:]]*{[[:space:]]*"hours"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' | head -n 1)"
		wear="$(printf '%s' "$out" | sed -n 's/.*"percentage_used"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' | head -n 1)"
		chk_ok "the $label $d: health PASSED${hours:+, $hours power-on hours}${wear:+, $wear % of its rated wear used}"
	done
	if [ "${3:-0}" = 1 ]; then
		chk_note "starting a short self-test of $2 (up to 5 minutes)"
		smartctl -t short "$2" >/dev/null 2>&1 || chk_problem "the short self-test of $2 could not be started"
		local waited=0 poll="${NEO_CONV_POLL_SECONDS:-10}" said
		while said="$(smartctl -c "$2" 2>/dev/null)" && grep -qi 'in progress' <<<"$said"; do
			if [ "$waited" -ge 300 ]; then
				chk_problem "the short self-test of $2 did not finish in 5 minutes"
				break
			fi
			sleep "$poll"
			waited=$((waited + poll))
		done
		{ said="$(smartctl -H -j "$2" 2>/dev/null)" && grep -Eq '"passed"[[:space:]]*:[[:space:]]*true' <<<"$said"; } || chk_problem "the new disk $2 does not pass its health check after the self-test"
	fi
}

# 8. hosts that are already encrypted or in a conversion are out of scope
chk_not_encrypted() {
	[ ! -e "$(mp /etc/neo/state-lock.conf)" ] || chk_problem "/etc/neo/state-lock.conf exists: this host has the state lock; a move of a locked host is out of scope"
	[ ! -e "$(mp /etc/neo/preboot.conf)" ] || chk_problem "/etc/neo/preboot.conf exists: this host is already encrypted; the move starts from a plain host"
	if [ -e "$(mp "$CONV_WINDOW_ROOT_FILE")" ] || [ -L "$(mp "$CONV_WINDOW_ROOT_FILE")" ]; then
		chk_problem "this root carries the conversion marker $CONV_WINDOW_ROOT_FILE: a conversion stopped inside its window; finish or roll it back first"
	fi
}

# 9. backups
chk_backups() { # for
	local list rc=0
	list="$(mktemp)"
	conv_exempt_list "$list" 2>/dev/null || true
	conv_backup_check "$(mp "")" 1 "$list" || rc=$?
	rm -f "$list"
	[ -z "$CONV_BACKUP_ELSEWHERE" ] || chk_note "not checked, these apps are on another computer (their data is not on this disk): $CONV_BACKUP_ELSEWHERE"
	case "$rc" in
	0) chk_ok "every stack and VM has a successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old" ;;
	1)
		if [ "$1" = cutover ]; then
			chk_problem "these have no successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old:$CONV_BACKUP_MISSING"
		else
			chk_note "these have no successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old (the cut-over refuses until each has one):$CONV_BACKUP_MISSING"
		fi
		;;
	*)
		if [ "$1" = cutover ]; then
			chk_problem "the backup records cannot be checked: $CONV_BACKUP_ERROR"
		else
			chk_note "the backup records cannot be checked yet: $CONV_BACKUP_ERROR"
		fi
		;;
	esac
}

# 10. the fit
chk_fit() { # from to mode
	local to="$2" mode="$3" used avail root_mib root_kib need boot_kib bytes lay
	used="$(df -kP "$(mp /)" 2>/dev/null | awk 'NR == 2 { print $3 }')"
	avail="$(df -kP "$(mp /)" 2>/dev/null | awk 'NR == 2 { print $4 }')"
	if ! [[ "$used" =~ ^[0-9]+$ ]]; then
		chk_problem "cannot read how much of / is used"
		return 0
	fi
	bytes="$(lsblk -bdno SIZE "$to" 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
	if [[ "$bytes" =~ ^[0-9]+$ ]] && lay="$(move_layout "$bytes" "$mode" 2>&1)"; then
		root_mib="$(printf '%s\n' "$lay" | sed -n '3p' | awk '{ print $2 }')"
		root_kib=$((root_mib * 1024))
		need=$((used * 11 / 10 + 4 * 1024 * 1024))
		if [ "$need" -le "$root_kib" ]; then
			chk_ok "the system (${used} KiB x 1.1 + 4 GiB) fits the root of the new disk (${root_kib} KiB)"
		else
			chk_problem "the system uses $used KiB; with 10 % and 4 GiB of room that is $need KiB, and the root of the new disk has $root_kib KiB"
		fi
	else
		chk_problem "the layout of the new disk cannot be made: ${lay:-cannot read its size}"
	fi
	boot_kib="$(du -skx "$(mp /boot)" 2>/dev/null | awk '{ print $1 }')"
	if [ -n "$boot_kib" ] && [ "$boot_kib" -gt 1572864 ]; then
		chk_problem "/boot uses $boot_kib KiB; the new /boot partition takes 1.5 GiB of kernels and images at most"
	fi
	if [ -n "$avail" ] && [ "$avail" -lt 1048576 ]; then
		chk_problem "the old root is full: free 1 GiB first; nothing was written"
	fi
}

# 11. encrypted: the unlock environment's inputs
chk_unlock_inputs() {
	local out pol=""
	if command -v neo-preboot >/dev/null 2>&1; then
		if out="$(neo-preboot prepare --check 2>&1)"; then
			chk_ok "the inputs of the unlock environment are in place (neo-preboot prepare --check)"
		else
			chk_problem "the unlock environment would be incomplete (run neo-preboot prepare): $(printf '%s' "$out" | tr '\n' ' ')"
		fi
	fi
	if out="$("$(mp /opt/neo/node/bin/node)" "$(mp /opt/neo/current/app/dist/statelock/cli-main.js)" conversion-check 2>&1)"; then
		chk_ok "the backup repository is reachable for the header backup (neo-unlock conversion-check)"
	else
		chk_problem "neo-unlock conversion-check fails: $(printf '%s' "$out" | tr '\n' ' ')"
	fi
	if dpkg-query -W dropbear-initramfs >/dev/null 2>&1; then
		chk_ok "dropbear-initramfs is installed"
	elif pol="$(apt-cache policy dropbear-initramfs 2>&1)" && grep -q 'Candidate: [^(]' <<<"$pol"; then
		chk_note "dropbear-initramfs is not installed here; it is installed in the new root (neo-preboot ensure-packages) before the first image is built"
	else
		chk_problem "dropbear-initramfs is neither installed nor available from apt: the unlock environment has no ssh. apt-cache policy says: $(printf '%s' "${pol:-nothing}" | head -n 3 | tr '\n' ' '). If the package lists are empty or old, run sudo apt-get update and check again."
	fi
}

# 12. neod jobs
chk_jobs() { # for
	local jobs
	jobs="$(conv_running_jobs)"
	[ -z "$jobs" ] && return 0
	if [ "$1" = cutover ]; then
		chk_problem "these neod jobs are running: $(printf '%s' "$jobs" | tr '\n' ' '). Wait for them or cancel them in neod"
	else
		chk_note "these neod jobs are running: $(printf '%s' "$jobs" | tr '\n' ' ') (the cut-over refuses while they run)"
	fi
}

# 14. /boot
chk_boot_location() { # from
	local target src
	target="$(findmnt -no TARGET -T /boot 2>/dev/null | head -n 1 || true)"
	if [ "$target" = /boot ]; then
		src="$(findmnt -no SOURCE /boot 2>/dev/null | head -n 1 || true)"
		if [ -n "$src" ] && conv_device_name_ok "$src" && [ "$(conv_parent_disk "$src")" = "$1" ]; then
			chk_ok "/boot is the partition $src of the old disk"
		else
			chk_problem "/boot is ${src:-a mount} that is not on a plain partition of --from $1"
		fi
	else
		chk_ok "/boot is a folder on /"
	fi
}

# 15. one root file system. The copy walks the root file system only (rsync -x), and fstab goes over unchanged: a separate partition or disk mounted below /
# (/var/lib/docker, /srv, /home, a volume folder) would be left behind, and the new system would mount it from where it is today and depend on it. The
# way back and the later erase of the old disk would then lose that data. So every local block-device mount other than /, /boot and /boot/efi is a
# problem, and nothing of it is copied. A data disk of neod (/srv/disks/diskN with neod's mount unit) is one too while it is mounted, but it needs no copy:
# its unit, and its keys when it is encrypted, go over with /etc, so it has its own sentence. Network shares, tmpfs, overlays (Docker's own) and binds of a folder of the root file system are not local file
# systems of their own; the mounts of the move itself ($MOVE_MNT, $MOVE_TMP) are not counted.
chk_other_mounts() {
	local out list data="" dir n
	out="$(findmnt -rno TARGET,SOURCE,FSTYPE 2>/dev/null || true)"
	for n in 1 2 3 4 5 6 7 8; do
		dir="/srv/disks/disk$n"
		[ -f "$(mp "/etc/systemd/system/srv-disks-disk$n.mount")" ] || continue
		printf '%s\n' "$out" | grep -q "^$dir /dev/" || continue
		data="$data${data:+, }$dir"
		out="$(printf '%s\n' "$out" | grep -v "^$dir /dev/" || true)"
	done
	if [ -n "$data" ]; then
		chk_problem "these data disks of neod are connected: $data. They are not part of the move and nothing on them is copied or changed. Stop each one in neod (Disk > Drives; stop the apps that use it first), then run this again. The new system connects them again at its first start"
	fi
	# Docker's store on a data disk: the disk cannot be stopped while Docker is on it, and the copy would have no images.
	# containerd's drop-in is what says so: the unit alone can be left over from a move back that was cut off.
	if [ -e "$(mp /etc/systemd/system/containerd.service.d/60-neo-docker-store.conf)" ]; then
		chk_problem "Docker's images are on a data disk of neod. The move would not copy them. Move them back to the system disk first (neod: Disk > Drives, Docker's images), then run this again. They can go to the data disk again afterwards"
	fi
	list="$(printf '%s\n' "$out" | awk -v mnt="$MOVE_MNT" -v tmp="$MOVE_TMP" '
		$2 ~ /^\/dev\// && $2 !~ /\[/ && $1 != "/" && $1 != "/boot" && $1 != "/boot/efi" && index($1, mnt) != 1 && index($1, tmp) != 1 {
			printf "%s%s (%s)", (n++ ? ", " : ""), $1, $2
		}')"
	if [ -n "$list" ]; then
		chk_problem "these local file systems are mounted below /: $list. The move handles a single root file system (with /boot and /boot/efi); their data would not be copied and the new system would still depend on them. Bring that data onto the root file system first, or move it by hand and unmount it"
	elif [ -z "$data" ]; then
		chk_ok "no other local file system is mounted below / (only /, /boot and /boot/efi)"
	fi
}

# move_check <from> <to> <encrypted|plain> <check|prepare|copy|cutover>
move_check() {
	local from="$1" to="$2" mode="$3" for="$4"
	MOVE_PROBLEMS=0
	case "$mode" in encrypted | plain) ;; *) conv_die "the mode must be encrypted or plain." ;; esac
	conv_say "checking $from (old) and $to (new), $mode, for $for. This reads only; it writes nothing."
	chk_disks "$from" "$to" "$mode"
	chk_target_state "$from" "$to" "$mode" "$for"
	chk_uefi
	chk_secure_boot
	chk_tools "$mode"
	chk_boot_settings
	chk_fstab_references "$from" "$to"
	chk_smart "$from" "$to" "$MOVE_SELF_TEST"
	chk_not_encrypted
	chk_backups "$for"
	chk_fit "$from" "$to" "$mode"
	chk_boot_location "$from"
	chk_other_mounts
	if [ "$mode" = encrypted ]; then chk_unlock_inputs; fi
	chk_jobs "$for"
	if [ -f "$(move_run_dir)/timings.env" ] && declare -F move_estimate >/dev/null; then move_estimate || true; fi
	if [ "$MOVE_PROBLEMS" -gt 0 ]; then
		conv_say "$MOVE_PROBLEMS problem(s): nothing was written, and nothing will be until they are gone."
		return 1
	fi
	conv_say "no problems."
}
