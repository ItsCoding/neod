#!/usr/bin/env bash
# shellcheck disable=SC2034
# The boot chain on the new disk (fstab, swap file, initramfs and GRUB in a chroot, the firmware entries) and the encrypted cut-over (the preboot
# config, the recovery key, the leak check). Sourced.
#
# The old disk's ESP and partitions are never written: only NVRAM changes (D6 of the plan). The removable fallback path EFI/BOOT/BOOTX64.EFI is
# written only by `finish`, so a half-made disk is never auto-detected as bootable.

# ---- the fstab, the swap file, RESUME ----
# move_rewrite_fstab <newroot> <old root uuid> <new root uuid> <old esp uuid> <new esp uuid> <boot uuid>
# The old UUIDs must each be in the fstab exactly once (as / and as /boot/efi); everything else stays as it is. /boot is added or rewritten to p2's
# UUID. Written to .neo-new, then moved over. No crypttab line is made for the root: the unlock environment opens it, never Debian's cryptroot (S4).
move_rewrite_fstab() {
	local root="$1" old_root="$2" new_root="$3" old_esp="$4" new_esp="$5" boot="$6" f out rc=0
	f="$root/etc/fstab"
	out="$f.neo-new"
	[ -f "$f" ] || conv_die "the new root has no /etc/fstab. The old disk is unchanged."
	awk -v oroot="UUID=$old_root" -v nroot="UUID=$new_root" -v oesp="UUID=$old_esp" -v nesp="UUID=$new_esp" -v boot="UUID=$boot" '
		function note(n) { printf "%s\n", n > "/dev/stderr" }
		/^[[:space:]]*#/ || NF < 2 { print; next }
		{
			for (i = 1; i <= NF; i++) {
				if ($i == oroot) { croot++ }
				if ($i == oesp) { cesp++ }
			}
			if ($2 == "/" && $1 == oroot) { $1 = nroot; rroot++ }
			else if ($2 == "/boot/efi" && $1 == oesp) { $1 = nesp; resp++ }
			else if ($2 == "/boot") { $1 = boot; rboot++ }
			print
		}
		END {
			if (croot != 1 || rroot != 1) { note("the UUID of the old root (" oroot ") is not in /etc/fstab exactly once as /"); exit 3 }
			if (cesp != 1 || resp != 1) { note("the UUID of the old ESP (" oesp ") is not in /etc/fstab exactly once as /boot/efi"); exit 3 }
			if (rboot > 1) { note("/etc/fstab has more than one /boot line"); exit 3 }
			if (rboot == 0) print boot " /boot ext4 defaults 0 2"
		}' "$f" >"$out" || rc=$?
	if [ "$rc" -ne 0 ]; then
		rm -f "$out"
		conv_die "/etc/fstab of the new root cannot be rewritten (above). The old disk is unchanged; fix the fstab and run cutover again."
	fi
	sync
	mv -f "$out" "$f"
	sync
}

# the old swap files come back as new files of the same size (a copied swap file would copy stale memory). None today, none after.
move_recreate_swapfile() { # newroot
	local root="$1" sw old size new
	while read -r sw; do
		[ -n "$sw" ] || continue
		old="$(mp "$sw")"
		if [ ! -f "$old" ]; then
			conv_warn "the fstab names the swap file $sw but there is none: no swap file is made"
			continue
		fi
		# shellcheck disable=SC2012
		size="$(ls -ln "$old" | awk '{ print $5 }')"
		[[ "$size" =~ ^[0-9]+$ ]] || conv_die "cannot read the size of $sw."
		new="$root$sw"
		mkdir -p "$(dirname "$new")"
		rm -f "$new"
		( umask 077; fallocate -l "$size" "$new" ) || conv_die "the swap file $sw could not be made on the new disk."
		chmod 0600 "$new"
		mkswap "$new" >/dev/null || conv_die "mkswap failed on $sw."
		conv_note "the swap file $sw is made new ($size bytes)"
	done < <(move_swapfiles)
}

# RESUME naming a device would wait for the old swap at every boot
move_fix_resume() { # newroot
	local f="$1/etc/initramfs-tools/conf.d/resume"
	[ -f "$f" ] || return 0
	grep -Eq '^RESUME=' "$f" || return 0
	grep -Eq '^RESUME=none[[:space:]]*$' "$f" && return 0
	awk '/^RESUME=/ { print "RESUME=none"; next } { print }' "$f" >"$f.neo-new"
	mv -f "$f.neo-new" "$f"
	conv_note "RESUME is none in the new root (hibernation does not move)"
}

# ---- the chroot ----
MOVE_CHROOT_BOUND=()
move_bind() { # mount args... <source> <destination>
	local dst="${*: -1}"
	[ -d "$dst" ] || mkdir -p "$dst"
	mount "$@" || conv_die "cannot mount $dst in the chroot of the new root."
	MOVE_CHROOT_BOUND+=("$dst")
}
move_chroot_bind() { # newroot
	local root="$1" tmp
	move_bind --bind /dev "$root/dev"
	move_bind --bind /dev/pts "$root/dev/pts"
	move_bind -t proc proc "$root/proc"
	move_bind -t sysfs sysfs "$root/sys"
	if [ -d "$(mp /sys/firmware/efi/efivars)" ] || [ -d "$(mp /sys/firmware/efi)" ]; then
		move_bind --bind /sys/firmware/efi/efivars "$root/sys/firmware/efi/efivars"
	fi
	move_bind -t tmpfs tmpfs "$root/run"
	tmp="$(mp "$MOVE_TMP")"
	if [ -d "$tmp" ]; then
		move_bind --bind "$tmp" "$root/run/neo-move"
		mount -o remount,ro,bind "$root/run/neo-move" || conv_warn "/run/neo-move could not be made read-only in the chroot"
	fi
}
# safe to call twice, and from the EXIT trap
move_chroot_unbind() {
	local i dst
	for ((i = ${#MOVE_CHROOT_BOUND[@]} - 1; i >= 0; i--)); do
		dst="${MOVE_CHROOT_BOUND[$i]}"
		umount "$dst" 2>/dev/null || conv_warn "$dst could not be unmounted; check mount | grep neo-move"
	done
	MOVE_CHROOT_BOUND=()
}

# In the order of the plan: the shared helper and the images with the unlock environment (encrypted) or a plain initramfs, GRUB without NVRAM, the
# menu, the pin (encrypted).
move_chroot_bootloader() { # newroot
	local root="$1"
	move_chroot_bind "$root"
	if [ "$L_MODE" = encrypted ]; then
		chroot "$root" neo-preboot ensure-packages || conv_die "neo-preboot ensure-packages failed in the new root (above). The old disk is unchanged."
		chroot "$root" neo-preboot refresh --now || conv_die "the images with the unlock environment could not be built in the new root (above). The old disk is unchanged."
	else
		chroot "$root" update-initramfs -u -k all || conv_die "update-initramfs failed in the new root (above). The old disk is unchanged."
	fi
	chroot "$root" grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian --no-nvram ||
		conv_die "grub-install failed in the new root (above). The old disk is unchanged."
	chroot "$root" update-grub || conv_die "update-grub failed in the new root (above). The old disk is unchanged."
	if [ "$L_MODE" = encrypted ]; then
		chroot "$root" neo-preboot pin || conv_die "neo-preboot pin found no kernel image that passed its check in the new root (above). The old disk is unchanged."
	fi
	move_chroot_unbind
}

# What the new disk must have before it may be called bootable (D5): the ESP stub searches /boot's file system, grub.cfg names the new root and not
# the old one, the shim is there, and the image carries what the mode needs.
move_boot_checks() { # newroot old_root_uuid
	local root="$1" old_root="$2" stub cfg img list bad=""
	stub="$root/boot/efi/EFI/debian/grub.cfg"
	cfg="$root/boot/grub/grub.cfg"
	if [ ! -f "$stub" ] || ! grep -Fq "$L_BOOT_UUID" "$stub"; then bad="$bad
  EFI/debian/grub.cfg on the new ESP does not search the file system of /boot ($L_BOOT_UUID)"; fi
	if [ ! -f "$cfg" ] || ! grep -Fq "root=UUID=$L_ROOT_UUID" "$cfg"; then bad="$bad
  grub.cfg does not name the new root (root=UUID=$L_ROOT_UUID)"; fi
	if [ -f "$cfg" ] && grep -Fq "$old_root" "$cfg"; then bad="$bad
  grub.cfg still names the old root UUID"; fi
	[ -f "$root/boot/efi/EFI/debian/shimx64.efi" ] || bad="$bad
  shimx64.efi is not on the new ESP"
	if [ "$L_MODE" = encrypted ]; then
		chroot "$root" neo-preboot check >/dev/null 2>&1 || bad="$bad
  neo-preboot check fails in the new root (the image lacks a piece of the unlock environment, or carries a forbidden file)"
	else
		# shellcheck disable=SC2012
		img="$(ls -1 "$root"/boot/initrd.img-* 2>/dev/null | sort -V | tail -n 1 || true)"
		# The listing is read in full first, then searched: `lsinitramfs | grep -q` under pipefail would end with SIGPIPE (141) as soon as grep -q
		# found the first nvme line, and the `!` would report "no nvme driver" for an image that has one.
		list=""
		[ -z "$img" ] || list="$(lsinitramfs "$img" 2>/dev/null)" || list=""
		if [ -z "$list" ] || ! grep -q nvme <<<"$list"; then bad="$bad
  the initramfs of the new root has no nvme driver"; fi
	fi
	if [ -n "$bad" ]; then
		conv_die "the new disk cannot boot yet:$bad
The old disk is unchanged; fix the cause and run cutover again."
	fi
	conv_note "the boot chain of the new disk is in place: the ESP stub, grub.cfg, the shim and the image check out"
}

move_boot_chain() { # newroot
	local root="$1" old_root old_esp
	old_root="$(findmnt -no UUID / | head -n 1 | tr -d '[:space:]')"
	old_esp="$(findmnt -no UUID /boot/efi | head -n 1 | tr -d '[:space:]')"
	[ -n "$old_root" ] && [ -n "$old_esp" ] || conv_die "cannot read the UUIDs of / and /boot/efi."
	move_rewrite_fstab "$root" "$old_root" "$L_ROOT_UUID" "$old_esp" "$L_ESP_UUID" "$L_BOOT_UUID"
	move_recreate_swapfile "$root"
	move_fix_resume "$root"
	move_chroot_bootloader "$root"
	move_boot_checks "$root" "$old_root"
}

# ---- the firmware entries ----
# the id (0001) of the entry with exactly this label, or nothing
move_efi_id() { # label
	efibootmgr -v 2>/dev/null | awk -v want="$1" '
		/^Boot[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]/ {
			id = substr($1, 5, 4)
			name = $0
			sub(/^Boot[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]\*? +/, "", name)
			sub(/\t.*/, "", name)
			if (name == want) { print id; exit }
		}'
}
move_efi_order() { efibootmgr -v 2>/dev/null | sed -n 's/^BootOrder: *//p' | head -n 1 | tr -d ' '; }
move_efi_part() { # partition device -> "disk number"
	local dev="$1" disk num
	disk="$(conv_parent_disk "$dev")"
	[ "$disk" != "$dev" ] || conv_die "$dev is not a partition."
	num="${dev#"$disk"}"
	num="${num#p}"
	[[ "$num" =~ ^[0-9]+$ ]] || conv_die "cannot read the partition number of $dev."
	printf '%s %s' "$disk" "$num"
}

# move_efi_entries <new ESP partition>: `neod old disk` (the loader of the entry that booted this system) and `neod new disk` (the new ESP), both
# appended to BootOrder without reordering, then BootNext = the new disk. Idempotent; an existing entry is never made twice. The Windows entry is left
# alone.
move_efi_entries() {
	local new_esp="$1" old_esp out cur loader order old_id new_id disk num
	old_esp="$(findmnt -no SOURCE /boot/efi | head -n 1 | tr -d '[:space:]')"
	[ -n "$old_esp" ] || conv_die "cannot tell which partition is the ESP of this system."
	out="$(efibootmgr -v)" || conv_die "efibootmgr does not work here."
	cur="$(printf '%s\n' "$out" | sed -n 's/^BootCurrent: *//p' | head -n 1)"
	loader="$(printf '%s\n' "$out" | grep -E "^Boot${cur}[* ]" | sed -n 's/.*File(\([^)]*\)).*/\1/p' | head -n 1)"
	[ -n "$loader" ] || conv_die "efibootmgr names no loader for the entry that booted this system (Boot$cur)."
	order="$(move_efi_order)"
	old_id="$(move_efi_id "$MOVE_EFI_OLD")"
	if [ -z "$old_id" ]; then
		read -r disk num <<<"$(move_efi_part "$old_esp")"
		efibootmgr -c -d "$disk" -p "$num" -L "$MOVE_EFI_OLD" -l "$loader" >/dev/null || conv_die "the boot entry '$MOVE_EFI_OLD' could not be made."
		old_id="$(move_efi_id "$MOVE_EFI_OLD")"
	fi
	new_id="$(move_efi_id "$MOVE_EFI_NEW")"
	if [ -z "$new_id" ]; then
		read -r disk num <<<"$(move_efi_part "$new_esp")"
		efibootmgr -c -d "$disk" -p "$num" -L "$MOVE_EFI_NEW" -l '\EFI\debian\shimx64.efi' >/dev/null || conv_die "the boot entry '$MOVE_EFI_NEW' could not be made."
		new_id="$(move_efi_id "$MOVE_EFI_NEW")"
	fi
	[ -n "$old_id" ] && [ -n "$new_id" ] || conv_die "the boot entries could not be read back."
	# a created entry goes first in BootOrder: put the order back as it was and append ours
	local want="$order" id
	for id in "$old_id" "$new_id"; do
		case ",$want," in *",$id,"*) ;; *) want="$want${want:+,}$id" ;; esac
	done
	if [ "$(move_efi_order)" != "$want" ]; then efibootmgr -o "$want" >/dev/null || conv_die "BootOrder could not be set."; fi
	efibootmgr -n "$new_id" >/dev/null || conv_die "BootNext could not be set to the new disk."
	conv_note "boot entries: '$MOVE_EFI_OLD' = Boot$old_id, '$MOVE_EFI_NEW' = Boot$new_id; the next boot (once) is the new disk; BootOrder: $want"
}

# On the new system: the permanent entry, the removable fallback, the trial entry gone, and the order: debian (now on the new ESP), the old disk,
# the rest in their old order.
move_efi_finish() {
	local deb old new order rest="" id want
	grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian || conv_die "grub-install (with the firmware entry) failed."
	grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian --removable --no-nvram || conv_die "grub-install --removable failed."
	old="$(move_efi_id "$MOVE_EFI_OLD")"
	new="$(move_efi_id "$MOVE_EFI_NEW")"
	if [ -n "$new" ]; then efibootmgr -b "$new" -B >/dev/null || conv_die "the entry '$MOVE_EFI_NEW' could not be deleted."; fi
	deb="$(move_efi_id debian)"
	[ -n "$deb" ] || conv_die "there is no 'debian' boot entry after grub-install."
	order="$(move_efi_order)"
	for id in $(printf '%s' "$order" | tr ',' ' '); do
		[ "$id" != "$deb" ] && [ "$id" != "$old" ] && [ "$id" != "$new" ] || continue
		rest="$rest${rest:+,}$id"
	done
	want="$deb${old:+,$old}${rest:+,$rest}"
	efibootmgr -o "$want" >/dev/null || conv_die "BootOrder could not be set."
	[ "$(move_efi_order)" = "$want" ] || conv_die "BootOrder is not what was set ($(move_efi_order) instead of $want)."
	conv_note "BootOrder: $want (debian on the new ESP, then the old disk)"
}

move_efi_bootnext_old() {
	local old
	old="$(move_efi_id "$MOVE_EFI_OLD")"
	[ -n "$old" ] || conv_die "there is no boot entry '$MOVE_EFI_OLD': choose the old disk in the firmware boot menu."
	efibootmgr -n "$old" >/dev/null || conv_die "BootNext could not be set to the old disk."
}

# ---- the encrypted cut-over (T16) ----
# keyslot 1 again, when the recovery key of `prepare` is gone (a reboot between prepare and the cut-over empties /run)
move_recovery_remake() { # key file
	local hex passphrase dashed
	hex="$(conv_recovery_key_hex)"
	passphrase="$(conv_recovery_passphrase "$hex")"
	[ "${#passphrase}" -eq 56 ] || conv_die "the recovery key could not be made."
	printf '%s' "$CONV_PASSWORD" | cryptsetup luksKillSlot --key-file=- -- "$L_ROOT_PART" 1 || conv_die "keyslot 1 of $L_ROOT_PART could not be cleared."
	conv_add_recovery_key "$L_ROOT_PART" "$passphrase" || conv_die "the new recovery key could not be added to keyslot 1 ($CONV_RECOVERY_ERROR)."
	dashed="$(conv_recovery_dashed "$passphrase")"
	( umask 077; printf '%s\n' "$dashed" >"$1" )
	chmod 0600 "$1"
	conv_warn "the recovery key made by prepare was lost with the reboot (it lived only in RAM): keyslot 1 holds a NEW key; it is shown at the end."
}

# Cut-over step 5 (encrypted), after verify and before the chroot work: the preboot config, the recovery key into the new root, and the proof that the
# unlock environment of the new disk would be complete. Any miss stops before the records.
move_encrypted_prepare_root() { # newroot
	local root="$1" tmp key d f missing=""
	pb_conf_write "$root/etc/neo/preboot.conf" "$L_ROOT_PARTUUID" fresh "$L_TAILSCALE"
	tmp="$(move_tmp_dir)"
	key="$tmp/recovery-key"
	if [ ! -s "$key" ]; then move_recovery_remake "$key"; fi
	d="$root/etc/neo/preboot/recovery"
	mkdir -p "$d"
	chmod 0700 "$root/etc/neo/preboot" "$d"
	( umask 077; cat "$key" >"$d/recovery-key" )
	chmod 0600 "$d/recovery-key"
	: >"$d/recovery-key.unseen"
	mkdir -p "$root/var/lib/neo"
	rm -f -- "$root/var/lib/neo/header-backup.pending"
	( umask 022; printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" >"$root/var/lib/neo/header-backup.pending" )
	chmod 0644 "$root/var/lib/neo/header-backup.pending"
	for f in etc/neo/preboot/authorized_keys etc/neo/preboot/net.env etc/neo/unlock-tls/cert.pem etc/neo/unlock-tls/key.pem; do
		[ -s "$root/$f" ] || missing="$missing /$f"
	done
	if [ "$L_TAILSCALE" = host ] && [ ! -s "$root/etc/neo/preboot/ts-unlock/tailscaled.state" ]; then
		missing="$missing /etc/neo/preboot/ts-unlock/tailscaled.state"
	fi
	if [ -n "$missing" ]; then
		conv_die "the unlock environment of the new disk would be incomplete (missing in the new root:$missing). The old disk is unchanged; run neo-preboot prepare and then cutover again."
	fi
	conv_note "preboot.conf, the recovery key (0600) and the header-backup marker are in the new root; the unlock inputs are complete"
}

# The number of records of a device (from MiB `skip`, 0 = from the start) that hold the token. A dd that fails and a grep that fails are failed checks,
# never "0 hits".
# grep -z: a record ends at a NUL, not at a newline. A discarded reserve or an empty /boot is zeros with no newline in tens of GiB; a plain grep -a would
# read that as one line into memory (measured: a 33 GiB partition kills it). The token has no NUL, so a record that holds it is found all the same.
# grep's own status is read apart: 0 = found, 1 = not found, anything else (2 = error, 137 = killed for memory) is not an answer.
move_raw_hits() { # device token [skip_mib]
	local dev="$1" token="$2" skip="${3:-0}" flag n rc=0
	flag="$(move_tmp_dir)/dd-failed"
	rm -f -- "$flag"
	n="$({ dd "if=$dev" bs=1M "skip=$skip" status=none 2>/dev/null || : >"$flag"; } | grep -a -z -c -F -- "$token")" || rc=$?
	[ ! -e "$flag" ] || conv_die "the leak check cannot read $dev. The old disk is unchanged; the new disk must not be used."
	case "$rc" in
	0 | 1) ;;
	*) conv_die "the leak check cannot scan $dev (grep exit $rc). The old disk is unchanged; the new disk must not be used." ;;
	esac
	printf '%s' "${n:-0}"
}

# The leak check after the final pass and the chroot work: the canary (a token the run folder carried through rsync) must be in the new root through the
# mapping, and nowhere on the parts that are readable without the password: the ESP, /boot and the reserve at the end. (The ciphertext of the root is
# not scanned: it would be a read of the whole disk inside the downtime.)
move_leak_check() { # newroot
	local root="$1" token n part end_mib disk
	disk="$(conv_parent_disk "$L_ROOT_PART")"
	token="$(cat "$(move_run_dir)/canary" 2>/dev/null || true)"
	[ -n "$token" ] || conv_die "the canary of the leak check is missing from $MOVE_RUN_DIR (copy plants it). Run copy again."
	n="$(grep -c -F -- "$token" "$root/var/lib/neo-move/canary" 2>/dev/null || true)"
	[ "${n:-0}" -ge 1 ] || conv_die "the canary did not arrive in the new root through the mapping: the copy is not what it should be. The old disk is unchanged."
	for part in "$L_ESP_PART" "$L_BOOT_PART"; do
		n="$(move_raw_hits "$part" "$token")"
		[ "$n" = 0 ] || conv_die "LEAK: the canary is on $part, which is readable without the password. The old disk is unchanged; the new disk must not be used."
	done
	end_mib="$(move_layout "$(lsblk -bdno SIZE "$disk" | head -n 1 | tr -d '[:space:]')" "$L_MODE" | sed -n 3p | awk '{ print $1 + $2 }')"
	n="$(move_raw_hits "$disk" "$token" "$end_mib")"
	[ "$n" = 0 ] || conv_die "LEAK: the canary is in the reserve at the end of $disk. The old disk is unchanged; the new disk must not be used."
	rm -f -- "$root/var/lib/neo-move/canary"
	conv_note "leak check: the canary is in the new root (through the mapping) and not on the ESP, /boot or the reserve"
}

# Printed once: the recovery key, with what to do next. Then the file on the tmpfs is shredded.
move_show_recovery_key() {
	local f key
	f="$(mp "$MOVE_TMP")/recovery-key"
	if [ ! -s "$f" ]; then
		conv_note "the recovery key was shown already (it is in the new root, /etc/neo/preboot/recovery/recovery-key, root only)"
		return 0
	fi
	key="$(cat "$f")"
	printf '\n'
	printf '==============================================================================\n'
	printf ' RECOVERY KEY of the new disk. It is shown ONCE. Write it down now and keep\n'
	printf ' it away from this box: it opens the disk when the password is lost.\n\n'
	printf '   %s\n\n' "$key"
	printf ' After the reboot unlock at your panel address (https://neo.<your zone>),\n'
	printf ' with ssh -p 2222 <login>@<this host>, or at the console; then run\n'
	printf '   sudo neo-unlock header-backup\n'
	printf '==============================================================================\n\n'
	shred -u "$f" 2>/dev/null || rm -f "$f"
	[ ! -e "$f" ] || conv_die "the recovery key file $f could not be removed."
}
