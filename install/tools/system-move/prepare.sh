#!/usr/bin/env bash
# shellcheck disable=SC2034
# move.sh prepare: partition and format the new disk (ESP + /boot + a root that is plain ext4 or LUKS2 with ext4 inside). The old disk is not written
# to except for the run folder and the record. Sourced.
#
# Every question is asked before the first write: the typed serial of the new disk (it names the device), for an encrypted move the typed phrase
# `encrypt the new disk` and the password twice. A cut at any later step leaves a PRE-RECORD (the record names the new disk by serial, its table id is
# still empty): `prepare` then refuses to go on without --redo, and --redo erases the earlier copy after a second typed phrase.

# The recovery key waits on a tmpfs until the cut-over writes it into the new root (the documented exception to "no secret in a file").
move_tmp_dir() { # -> prints the folder
	local d fs
	d="$(mp "$MOVE_TMP")"
	mkdir -p "$d"
	chmod 0700 "$d"
	# /run itself is a tmpfs whose pages may go to the swap of the old, unencrypted disk; this one is never swapped out
	mountpoint -q "$d" 2>/dev/null || mount -t tmpfs -o noswap,mode=0700,size=1m tmpfs "$d" ||
		conv_die "a memory file system that is never swapped out cannot be mounted on $MOVE_TMP: the recovery key must never touch a disk. Nothing was written."
	fs="$(findmnt -no FSTYPE -T "$d" 2>/dev/null | head -n 1 || true)"
	[ "$fs" = tmpfs ] || conv_die "$MOVE_TMP is not on a tmpfs ($fs): the recovery key must never touch a disk. Nothing was written."
	printf '%s' "$d"
}

# Everything an earlier run left on the new disk goes: a mapper that is still open, the file systems, the table.
move_wipe_target() { # disk
	local disk="$1" name
	if [ -e "$(mp "/dev/mapper/$MOVE_MAPPER")" ]; then
		cryptsetup close "$MOVE_MAPPER" || conv_die "the mapper $MOVE_MAPPER of an earlier run cannot be closed. Nothing was erased."
	fi
	while read -r name; do
		[ -n "$name" ] || continue
		[ "$name" != "$(basename "$disk")" ] || continue
		wipefs --all "/dev/$name" >/dev/null || conv_die "wipefs failed on /dev/$name."
	done < <(lsblk -nro NAME "$disk" 2>/dev/null || true)
	sfdisk --delete "$disk" >/dev/null 2>&1 || true
	wipefs --all "$disk" >/dev/null || conv_die "wipefs failed on $disk."
	partprobe "$disk" >/dev/null 2>&1 || true
}

# the file system UUID of a device, from the device itself
move_fs_uuid() {
	local u
	u="$(blkid -s UUID -o value "$1" 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
	[[ "$u" =~ ^[A-Za-z0-9-]+$ ]] || conv_die "cannot read the file system UUID of $1."
	printf '%s' "$u"
}

cmd_prepare() {
	local from="$MOVE_FROM" to="$MOVE_TO" mode="$MOVE_MODE" rec state serial model size layout esp boot root
	local pre_state="" pre_role="" hex="" passphrase="" dashed="" tmpdir="" rootfs ts_mode ident_to ident_from
	[ "$mode" != encrypted ] || move_need_cryptsetup
	rec="$(mp "$MOVE_RECORD")"
	if [ -f "$rec" ]; then
		pre_state="$(move_record_get "$rec" state || true)"
		case "$pre_state" in
		superseded) conv_die "the record says the old disk is held back (cut-over done): the new disk holds the system now. Use move.sh boot-new, or move.sh way-back --confirm on this disk. Nothing was changed." ;;
		esac
		# This system came from an earlier move (record target/trial or target/kept): the record is what recognises the old disk (its way back, its
		# half-done erase). A new record would lose that, so it is replaced only when the owner says so (--redo and the typed phrase below).
		pre_role="$(move_record_get "$rec" role || true)"
		if [ "$pre_role" = target ]; then
			case "$pre_state" in
			trial | kept)
				[ "$MOVE_REDO" = 1 ] || conv_die "the record says this system is the result of an earlier move (state $pre_state): finish it and erase or keep the old disk first (move.sh status says what is next). prepare --redo forgets that move and starts another. Nothing was changed."
				;;
			esac
		fi
	fi
	conv_say "step 1: the checks"
	move_check "$from" "$to" "$mode" prepare || conv_die "the checks found problems (above). Nothing was written."
	if [ "$MOVE_TO_PREPARED" = 1 ] && [ "$MOVE_REDO" != 1 ]; then
		conv_die "an earlier run prepared $to (the record $MOVE_RECORD names it). Run prepare --redo to erase that copy and make it again. Nothing was changed."
	fi
	if [ "$pre_state" = copied ] && [ "$MOVE_REDO" != 1 ]; then
		conv_die "the record says the copy of an earlier run was done: prepare --redo starts again. Nothing was changed."
	fi
	serial="$(conv_lsfield SERIAL "$to")"
	model="$(conv_lsfield MODEL "$to")"
	size="$(lsblk -bdno SIZE "$to" | head -n 1 | tr -d '[:space:]')"
	layout="$(move_layout "$size" "$mode")"

	# every question before the first write
	conv_confirm "$serial" "The new disk will be erased and partitioned (ESP 1 GiB, /boot, a $mode root, a reserve of $MOVE_RESERVE_GIB GiB left empty):
  $to  $model  serial $serial  $((size / 1000000000)) GB
Nothing is written to the old disk $from except the record /etc/neo/system-move.json and the folder $MOVE_RUN_DIR.
Type the serial of the new disk to go on."
	if [ "$pre_role" = target ] && { [ "$pre_state" = trial ] || [ "$pre_state" = kept ]; }; then
		conv_confirm "forget the last move" "The record $MOVE_RECORD says this system is the result of an earlier move (state $pre_state). It is replaced: the old disk of that move is no longer recognised, no longer locked as kept, and an erase that was started on it cannot be repeated through the record. Finish or erase that move first unless you mean this."
	fi
	if [ "$MOVE_TO_PREPARED" = 1 ]; then
		conv_confirm "erase the earlier move copy" "$to carries the copy of an earlier run (partitions neo-efi, neo-boot, neo-root). It is erased: file systems, the LUKS volume and the partition table."
	fi
	if [ "$mode" = encrypted ]; then
		conv_confirm "encrypt the new disk" "The root of $to ($serial) becomes a LUKS2 volume (argon2id). Everything the move copies there is encrypted; the ESP and /boot stay readable (kernels, GRUB, the unlock environment)."
		conv_ask_new_password
		tmpdir="$(move_tmp_dir)"
		hex="$(conv_recovery_key_hex)"
		passphrase="$(conv_recovery_passphrase "$hex")"
		[ "${#passphrase}" -eq 56 ] || conv_die "the recovery key could not be made. Nothing was written."
		dashed="$(conv_recovery_dashed "$passphrase")"
	fi

	conv_say "step 2: the new disk"
	local busy
	busy="$(move_disk_in_use "$to")"
	[ -z "$busy" ] || conv_die "$(head -n 1 <<<"$busy"). Nothing was written."
	ident_from="$from|$(move_disk_identity "$from")"
	ident_to="$to|$(move_disk_identity "$to")"
	move_make_run_dir
	if [ "$MOVE_TO_PREPARED" = 1 ]; then move_wipe_target "$to"; ident_to="$to|$(move_disk_identity "$to")"; fi
	# the pre-record, before the first write to the new disk
	move_record_write "$(mp "")" source preparing "$mode" "$ident_from" "$ident_to"
	# TRIM is what forgets what a used disk held. Where it does not work, an encrypted move must not leave that readable beside the new volume (the reserve
	# and unused blocks are never written), so the whole disk is overwritten. Nothing is stopped yet; asking instead would offer to leave it readable.
	# Never -f: it would take away the kernel's refusal of a disk in use. stdin is /dev/null because on a terminal blkdiscard asks for -f when the disk
	# holds a signature (an empty partition table is one); what is on this disk was looked at by the checks and confirmed with its serial.
	local said
	if ! said="$(blkdiscard "$to" </dev/null 2>&1)"; then
		if [ "$mode" = encrypted ]; then
			conv_warn "blkdiscard (TRIM) of $to did not work: $said. What the disk held before would stay readable outside the encrypted volume, so the whole disk is overwritten with zeros now. This can take hours on a large disk; the system keeps running."
			said="$(blkdiscard -z "$to" </dev/null 2>&1)" ||
				conv_die "$to could not be overwritten with zeros either: $said. An encrypted move onto it could leave its old data readable. Check the disk, then run prepare --redo."
		else
			conv_warn "blkdiscard (TRIM) of $to did not work ($said); the partitions are made anyway"
		fi
	fi
	move_sfdisk_script "$layout" | sfdisk --quiet -- "$to" >/dev/null || conv_die "sfdisk failed on $to. The record names the disk; run prepare --redo."
	partprobe "$to" >/dev/null 2>&1 || true
	udevadm settle >/dev/null 2>&1 || true
	local l1 l2 l3
	l1="$(printf '%s\n' "$layout" | sed -n 1p)"
	l2="$(printf '%s\n' "$layout" | sed -n 2p)"
	l3="$(printf '%s\n' "$layout" | sed -n 3p)"
	esp="$(move_find_part "$to" "${l1% *}" "${l1#* }" neo-efi)"
	boot="$(move_find_part "$to" "${l2% *}" "${l2#* }" neo-boot)"
	root="$(move_find_part "$to" "${l3% *}" "${l3#* }" neo-root)"
	conv_note "partitions: ESP $esp, /boot $boot, root $root"

	conv_say "step 3: the file systems"
	mkfs.vfat -F 32 -n NEO-EFI "$esp" >/dev/null
	mkfs.ext4 -q -L neo-boot "$boot"
	if [ "$mode" = plain ]; then
		mkfs.ext4 -q -L neo-root "$root"
		rootfs="$root"
	else
		conv_luks_format "$root" || conv_die "luksFormat failed on $root. Run prepare --redo."
		conv_add_recovery_key "$root" "$passphrase" || conv_die "the recovery key could not be added to keyslot 1 of $root ($CONV_RECOVERY_ERROR). Run prepare --redo."
		( umask 077; printf '%s\n' "$dashed" >"$tmpdir/recovery-key" )
		chmod 0600 "$tmpdir/recovery-key"
		conv_luks_open "$root" "$MOVE_MAPPER" --allow-discards || conv_die "the new volume does not open. Run prepare --redo."
		rootfs="$(mp "/dev/mapper/$MOVE_MAPPER")"
		mkfs.ext4 -q -L neo-root "$rootfs"
	fi
	local esp_uuid boot_uuid root_uuid root_partuuid esp_partuuid boot_partuuid
	esp_uuid="$(move_fs_uuid "$esp")"
	boot_uuid="$(move_fs_uuid "$boot")"
	root_uuid="$(move_fs_uuid "$rootfs")"
	if [ "$mode" = encrypted ]; then cryptsetup close "$MOVE_MAPPER" || conv_warn "the volume $MOVE_MAPPER stays open; close it with cryptsetup close $MOVE_MAPPER"; fi
	root_partuuid="$(conv_lsfield PARTUUID "$root" | tr 'A-F' 'a-f')"
	esp_partuuid="$(conv_lsfield PARTUUID "$esp" | tr 'A-F' 'a-f')"
	boot_partuuid="$(conv_lsfield PARTUUID "$boot" | tr 'A-F' 'a-f')"
	# the cut-over writes them into the preboot config and the disk identity: an empty one (lsblk without udev) must stop here, not in the downtime
	local what pu
	for what in "ESP $esp_partuuid" "/boot $boot_partuuid" "root $root_partuuid"; do
		pu="${what#* }"
		[[ "$pu" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
			conv_die "lsblk reports no partition UUID for the new ${what%% *} partition (is udev running?). The record names the disk; fix that and run prepare --redo."
	done
	ts_mode=off
	if [ "$mode" = encrypted ] && [ -s "$(mp "$PB_DIR/ts-unlock/tailscaled.state")" ]; then ts_mode=host; fi

	conv_say "step 4: the layout and the record"
	{
		printf 'MODE=%s\n' "$mode"
		printf 'ESP_PART=%s\nBOOT_PART=%s\nROOT_PART=%s\n' "$esp" "$boot" "$root"
		printf 'ESP_UUID=%s\nBOOT_UUID=%s\nROOT_UUID=%s\n' "$esp_uuid" "$boot_uuid" "$root_uuid"
		printf 'ESP_PARTUUID=%s\nBOOT_PARTUUID=%s\nROOT_PARTUUID=%s\n' "$esp_partuuid" "$boot_partuuid" "$root_partuuid"
		printf 'TAILSCALE=%s\nCREATED=%s\n' "$ts_mode" "$(conv_now)"
	} >"$(move_run_dir)/layout.env.new"
	mv -f "$(move_run_dir)/layout.env.new" "$(move_run_dir)/layout.env"
	sync
	# the record last: only a finished prepare lets `copy` go on
	ident_to="$to|$(move_disk_identity "$to")"
	move_record_write "$(mp "")" source preparing "$mode" "$ident_from" "$ident_to"
	conv_say "the new disk is ready. Next: move.sh copy (online; it can run again as often as you like)."
	if [ "$mode" = encrypted ]; then
		conv_note "the recovery key is kept in $MOVE_TMP (a tmpfs) until the cut-over writes it into the new root; it is shown once, at the end of the cut-over."
	fi
}
