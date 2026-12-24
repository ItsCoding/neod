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
# move_fstab_rewritten <fstab> <old root uuid> <new root uuid> <old esp uuid> <new esp uuid> <boot uuid>: the rewritten fstab on stdout; the reasons it cannot
# be rewritten on stderr and exit 3. The cut-over uses it (move_rewrite_fstab) and `check` runs it on the old fstab with made-up new UUIDs, so that a fstab
# the cut-over would refuse is found before the downtime and not in it.
move_fstab_rewritten() {
	awk -v oroot="UUID=$2" -v nroot="UUID=$3" -v oesp="UUID=$4" -v nesp="UUID=$5" -v boot="UUID=$6" '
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
		}' "$1"
}
move_rewrite_fstab() {
	local root="$1" old_root="$2" new_root="$3" old_esp="$4" new_esp="$5" boot="$6" f out rc=0
	f="$root/etc/fstab"
	out="$f.neo-new"
	[ -f "$f" ] || conv_die "the new root has no /etc/fstab. The old disk is unchanged."
	move_fstab_rewritten "$f" "$old_root" "$new_root" "$old_esp" "$new_esp" "$boot" >"$out" || rc=$?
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
# the mount points of the chroot, in the order they are bound
move_chroot_dests() { # newroot
	printf '%s\n' "$1/dev" "$1/dev/pts" "$1/proc" "$1/sys" "$1/sys/firmware/efi/efivars" "$1/run" "$1/run/neo-move"
}
# A run that was killed with its binds mounted (a dropped ssh session, no reboot) leaves them behind. Nothing is bound on top of them: they are unmounted
# first, the last one bound first.
move_chroot_clear_stale() { # newroot
	local dst i n
	local dests=()
	while IFS= read -r dst; do dests+=("$dst"); done < <(move_chroot_dests "$1")
	for ((i = ${#dests[@]} - 1; i >= 0; i--)); do
		dst="${dests[$i]}"
		n=0
		while mountpoint -q "$dst" 2>/dev/null; do
			umount "$dst" || conv_die "$dst is still mounted from an earlier run and cannot be unmounted (busy?). The old disk is unchanged; unmount it or reboot, then run cutover again."
			n=$((n + 1))
			[ "$n" -lt 8 ] || conv_die "$dst is mounted more than seven times over: unmount it by hand or reboot."
		done
	done
}
move_chroot_bind() { # newroot
	local root="$1" tmp
	move_chroot_clear_stale "$root"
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
# The chroot's own changes to the new root, undone on every exit (the EXIT trap included): its /etc/resolv.conf and its initramfs update setting.
#
# apt needs names to resolve. On a Debian 13 /etc/resolv.conf is usually a link into /run (systemd-resolved, NetworkManager); the chroot has a fresh tmpfs
# as /run, so the link dangles. For the time of apt the link is moved aside and a COPY of the host's resolver takes its place.
MOVE_RESOLV_ROOT=""
move_resolv_bind() { # newroot
	local root="$1" f content
	f="$root/etc/resolv.conf"
	content="$(cat "$(mp /etc/resolv.conf)" 2>/dev/null || true)"
	if [ -z "$content" ]; then
		conv_warn "this host's /etc/resolv.conf cannot be read: apt in the new root may not resolve names"
		return 0
	fi
	if [ -L "$f" ]; then mv -f -- "$f" "$f.neo-move-orig"; elif [ -s "$f" ]; then return 0; fi
	mkdir -p "$root/etc"
	printf '%s\n' "$content" >"$f"
	MOVE_RESOLV_ROOT="$root"
}
move_resolv_restore() {
	local f
	[ -n "$MOVE_RESOLV_ROOT" ] || return 0
	f="$MOVE_RESOLV_ROOT/etc/resolv.conf"
	rm -f -- "$f"
	if [ -L "$f.neo-move-orig" ] || [ -e "$f.neo-move-orig" ]; then mv -f -- "$f.neo-move-orig" "$f"; fi
	MOVE_RESOLV_ROOT=""
}
# dropbear-initramfs' postinst runs `update-initramfs -u`. In the chroot that build would run the neo hook before the unlock environment is whole, and a
# failure of it fails dpkg and with it the move. update_initramfs=no (update-initramfs.conf) turns that build into a no-op for the time of apt; the one
# build comes afterwards, from `neo-preboot refresh --now`.
MOVE_UIC_ROOT=""
move_initramfs_hold() { # newroot
	local root="$1" f
	f="$root/etc/initramfs-tools/update-initramfs.conf"
	mkdir -p "$(dirname "$f")"
	if [ -f "$f" ]; then
		cp -p -- "$f" "$f.neo-move-orig"
		{ grep -v '^update_initramfs=' "$f" || true; printf 'update_initramfs=no\n'; } >"$f.neo-new"
		mv -f -- "$f.neo-new" "$f"
	else
		printf 'update_initramfs=no\n' >"$f"
	fi
	MOVE_UIC_ROOT="$root"
}
move_initramfs_release() {
	local f
	[ -n "$MOVE_UIC_ROOT" ] || return 0
	f="$MOVE_UIC_ROOT/etc/initramfs-tools/update-initramfs.conf"
	rm -f -- "$f"
	if [ -f "$f.neo-move-orig" ]; then mv -f -- "$f.neo-move-orig" "$f"; fi
	MOVE_UIC_ROOT=""
}
# safe to call twice, and from the EXIT trap (every exit path of the chroot work, conv_die included, ends here)
move_chroot_unbind() {
	local i dst
	move_initramfs_release
	move_resolv_restore
	for ((i = ${#MOVE_CHROOT_BOUND[@]} - 1; i >= 0; i--)); do
		dst="${MOVE_CHROOT_BOUND[$i]}"
		umount "$dst" 2>/dev/null || conv_warn "$dst could not be unmounted; check mount | grep neo-move"
	done
	MOVE_CHROOT_BOUND=()
}

# The package files that move_predownload_packages fetched before the downtime go into the new root's apt cache, so that `ensure-packages --offline-first` needs no
# network. The run folder is not copied to the new root (it stays on the old one), so they are put there by hand.
move_stage_packages() { # newroot
	local dir debs
	dir="$(move_run_dir)/debs"
	debs="$(find "$dir" -maxdepth 1 -name '*.deb' 2>/dev/null | head -n 1 || true)"
	[ -n "$debs" ] || return 0
	mkdir -p "$1/var/cache/apt/archives"
	cp -p -- "$dir"/*.deb "$1/var/cache/apt/archives/" || conv_warn "the package files downloaded before could not be copied into the new root: the network is used"
}

# In the order of the plan: the shared helper and the images with the unlock environment (encrypted) or a plain initramfs, GRUB without NVRAM, the
# menu, the pin (encrypted).
#
# The order of the encrypted chroot work, and why:
#   1 the chroot is bound; the resolver of the host is copied over a /etc/resolv.conf that is a link into /run (apt must resolve names)
#   2 neo-preboot ensure-packages: dropbear-initramfs, its options, the lean-image setting, the kernel pin hooks. The new root is the first place the
#     package can go: a copy of the running system holds it only after the final pass (the pass deletes what the source does not have), and the old
#     host must not get a package or a rebuilt image for the move. So this runs inside the downtime. The package files were downloaded before the
#     downtime (move_predownload_packages, into the run folder; copied into the new root's apt cache here), so it installs them without any network
#     (--offline-first); the host's network is only the fallback. During it
#     update-initramfs.conf says update_initramfs=no: the package's own postinst build, which would run the neo hook before the options and the pin
#     hook are in place, does nothing
#   3 the resolver and the setting are put back
#   4 neo-preboot refresh --now: the ONE image build, with the settings of the host, the options and the hook all in place
#   5 grub-install --no-nvram, update-grub, neo-preboot pin
MOVE_PREBOOT_CHECK=""
move_chroot_bootloader() { # newroot
	local root="$1"
	move_chroot_bind "$root"
	if [ "$L_MODE" = encrypted ]; then
		move_resolv_bind "$root"
		move_initramfs_hold "$root"
		move_stage_packages "$root"
		chroot "$root" neo-preboot ensure-packages --offline-first || conv_die "neo-preboot ensure-packages failed in the new root (above). The old disk is unchanged."
		move_initramfs_release
		move_resolv_restore
		# stage 80 of the installer enables these only on a host that is encrypted when it runs; the old host was not, so the units of the copy are installed but
		# not enabled, and the new host would never refresh its image after a certificate renewal (found by the QEMU proof E1: verify.sh failed on both)
		chroot "$root" systemctl enable neo-preboot-refresh.path neo-preboot-refresh.timer ||
			conv_die "the refresh units of the unlock environment could not be enabled in the new root (above). The old disk is unchanged."
		chroot "$root" neo-preboot refresh --now || conv_die "the images with the unlock environment could not be built in the new root (above). The old disk is unchanged."
	else
		chroot "$root" update-initramfs -u -k all || conv_die "update-initramfs failed in the new root (above). The old disk is unchanged."
	fi
	chroot "$root" grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian --no-nvram ||
		conv_die "grub-install failed in the new root (above). The old disk is unchanged."
	chroot "$root" update-grub || conv_die "update-grub failed in the new root (above). The old disk is unchanged."
	MOVE_PREBOOT_CHECK=""
	if [ "$L_MODE" = encrypted ]; then
		chroot "$root" neo-preboot pin || conv_die "neo-preboot pin found no kernel image that passed its check in the new root (above). The old disk is unchanged."
		# while /dev, /proc and /sys are still bound: unbound, a `2>/dev/null` inside would make a regular file $root/dev/null, and a check that needs /proc would
		# fail for a reason that has nothing to do with the image (and then fail the cut-over every time). move_boot_checks reads the answer.
		if chroot "$root" neo-preboot check >/dev/null 2>&1; then MOVE_PREBOOT_CHECK=ok; else MOVE_PREBOOT_CHECK=failed; fi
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
		[ "${MOVE_PREBOOT_CHECK:-}" = ok ] || bad="$bad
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
# A label alone never decides anything: an entry of an earlier prepare or move keeps its label and points at a partition that is gone, or at another
# disk. An entry counts only when the partition id in its HD(n,GPT,<id>,...) is the one of a partition that is there now and that it has to point at.

# "<boot id> <partition id in lower case, or ->" for every entry with exactly this label
move_efi_list() { # label
	efibootmgr -v 2>/dev/null | awk -v want="$1" '
		/^Boot[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]/ {
			id = substr($1, 5, 4)
			name = $0
			sub(/^Boot[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]\*? +/, "", name)
			sub(/\t.*/, "", name)
			if (name != want) next
			guid = "-"
			# the HD() node of the device path, wherever it stands: a firmware may write the full path (PciRoot(..)/../HD(..)/File(..))
			path = index($0, "\t") ? tolower(substr($0, index($0, "\t") + 1)) : ""
			if ((at = index(path, "hd("))) {
				path = substr(path, at)
				sub(/\).*/, "", path)
				if ((at = index(path, ",gpt,"))) { guid = substr(path, at + 5); sub(/,.*/, "", guid) }
			}
			print id, guid
		}'
}
# the first entry with this label that points at exactly this partition, or nothing
move_efi_id_on() { # label partition-id
	move_efi_list "$1" | awk -v want="$2" '$2 == want && !found { print $1; found = 1 }'
}
move_efi_order() { efibootmgr -v 2>/dev/null | sed -n 's/^BootOrder: *//p' | head -n 1 | tr -d ' '; }
# efibootmgr must answer before anything is written: the lookups are assignments, and under set -e a failing one ends the tool without a word.
move_efi_need() {
	efibootmgr -v >/dev/null 2>&1 || conv_die "efibootmgr does not work here (run: efibootmgr -v): the boot entries cannot be changed. Nothing was changed."
}
move_efi_part() { # partition device -> "disk number"
	local dev="$1" disk num
	disk="$(conv_parent_disk "$dev")"
	[ "$disk" != "$dev" ] || conv_die "$dev is not a partition."
	num="${dev#"$disk"}"
	num="${num#p}"
	[[ "$num" =~ ^[0-9]+$ ]] || conv_die "cannot read the partition number of $dev."
	printf '%s %s' "$disk" "$num"
}
move_efi_partuuid() { # partition device
	local id
	id="$(conv_lsfield PARTUUID "$1" | tr 'A-F' 'a-f')"
	[ -n "$id" ] || conv_die "lsblk reports no partition id for $1: no boot entry for it can be checked."
	printf '%s' "$id"
}

# `neod old disk` as the new disk sees it: the entry that points at a partition of the recorded old disk that is there now, or nothing
move_efi_old_id() { # record
	local parts present id guid
	parts=",$(move_record_get "$1" source.partUuids | tr 'A-F' 'a-f' || true),"
	present="$(lsblk -nro PARTUUID 2>/dev/null | tr 'A-F' 'a-f' || true)"
	while read -r id guid; do
		[ -n "$guid" ] || continue
		case "$parts" in *",$guid,"*) ;; *) continue ;; esac
		grep -qxF -- "$guid" <<<"$present" || continue
		printf '%s' "$id"
		return 0
	done <<<"$(move_efi_list "$MOVE_EFI_OLD")"
}

# move_efi_ensure <label> <partition> <loader>: the entry with this label on this partition, made when there is none, its id in MOVE_EFI_ID. Entries with
# the same label that point anywhere else are deleted, and only after the right one was read back: there is never a moment with less to boot from.
move_efi_ensure() {
	local label="$1" esp="$2" loader="$3" want id other guid part disk num
	# assigned first: a refusal inside $(...) ends only the substitution, and inside `<<<` nothing sees that
	want="$(move_efi_partuuid "$esp")" || exit 1
	id="$(move_efi_id_on "$label" "$want")"
	if [ -z "$id" ]; then
		part="$(move_efi_part "$esp")" || exit 1
		read -r disk num <<<"$part"
		efibootmgr -c -d "$disk" -p "$num" -L "$label" -l "$loader" >/dev/null || conv_die "the boot entry '$label' could not be made."
		id="$(move_efi_id_on "$label" "$want")"
		[ -n "$id" ] || conv_die "the boot entry '$label' does not read back with the partition id of $esp ($want). No entry was deleted."
	fi
	while read -r other guid; do
		[ -n "$other" ] && [ "$guid" != "$want" ] || continue
		efibootmgr -b "$other" -B >/dev/null </dev/null || conv_die "the stale boot entry '$label' (Boot$other) could not be deleted."
		MOVE_EFI_GONE="$MOVE_EFI_GONE,$other"
		conv_note "deleted the boot entry '$label' (Boot$other) of an earlier move: it does not point at $esp"
	done <<<"$(move_efi_list "$label")"
	MOVE_EFI_ID="$id"
}

# every entry with this label (the trial entry, once it has done its work)
move_efi_delete_all() { # label
	local id guid
	while read -r id guid; do
		[ -n "$id" ] || continue
		efibootmgr -b "$id" -B >/dev/null </dev/null || return 1
	done <<<"$(move_efi_list "$1")"
}

# move_efi_entries <new ESP partition>: `neod old disk` (the loader of the entry that booted this system) and `neod new disk` (the new ESP), both
# appended to BootOrder without reordering, then BootNext = the new disk. Idempotent; a right entry is never made twice. The Windows entry is left
# alone.
move_efi_entries() {
	local new_esp="$1" old_esp out cur loader order old_id new_id
	old_esp="$(findmnt -no SOURCE /boot/efi | head -n 1 | tr -d '[:space:]')"
	[ -n "$old_esp" ] || conv_die "cannot tell which partition is the ESP of this system."
	out="$(efibootmgr -v)" || conv_die "efibootmgr does not work here."
	cur="$(printf '%s\n' "$out" | sed -n 's/^BootCurrent: *//p' | head -n 1)"
	loader="$(printf '%s\n' "$out" | grep -E "^Boot${cur}[* ]" | sed -n 's/.*File(\([^)]*\)).*/\1/p' | head -n 1)"
	[ -n "$loader" ] || conv_die "efibootmgr names no loader for the entry that booted this system (Boot$cur)."
	order="$(move_efi_order)"
	MOVE_EFI_GONE=""
	move_efi_ensure "$MOVE_EFI_OLD" "$old_esp" "$loader"
	old_id="$MOVE_EFI_ID"
	move_efi_ensure "$MOVE_EFI_NEW" "$new_esp" '\EFI\debian\shimx64.efi'
	new_id="$MOVE_EFI_ID"
	# a created entry goes first in BootOrder: put the order back as it was, without what was deleted, and append ours
	local want="" id
	for id in $(printf '%s' "$order" | tr ',' ' '); do
		case "$MOVE_EFI_GONE," in *",$id,"*) continue ;; esac
		want="$want${want:+,}$id"
	done
	for id in "$old_id" "$new_id"; do
		case ",$want," in *",$id,"*) ;; *) want="$want${want:+,}$id" ;; esac
	done
	if [ "$(move_efi_order)" != "$want" ]; then efibootmgr -o "$want" >/dev/null || conv_die "BootOrder could not be set."; fi
	efibootmgr -n "$new_id" >/dev/null || conv_die "BootNext could not be set to the new disk."
	conv_note "boot entries: '$MOVE_EFI_OLD' = Boot$old_id, '$MOVE_EFI_NEW' = Boot$new_id; the next boot (once) is the new disk; BootOrder: $want"
}

# On the new system: the permanent entry, the removable fallback, the trial entry gone, and the order: debian (now on the new ESP), the old disk,
# the rest in their old order.
move_efi_finish() { # record
	local esp old deb order rest="" id want
	move_efi_need
	esp="$(move_record_get "$1" target.partUuids | awk -F, '{ print tolower($1) }')"
	[ -n "$esp" ] || conv_die "the record names no partition id for the new ESP. Nothing was changed."
	grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian || conv_die "grub-install (with the firmware entry) failed."
	grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian --removable --no-nvram || conv_die "grub-install --removable failed."
	deb="$(move_efi_id_on debian "$esp")"
	[ -n "$deb" ] || conv_die "there is no 'debian' boot entry that points at the new ESP after grub-install. The entry '$MOVE_EFI_NEW' stays and the move is not finished. Look with  efibootmgr -v : there must be an entry named debian whose path holds HD(...,GPT,$esp,...), the ESP of the new disk. If it is missing, the firmware did not keep what grub-install wrote (its memory is full or write-protected): put that right, then run finish again."
	# only now: the permanent entry is proven, the trial one can go
	move_efi_delete_all "$MOVE_EFI_NEW" || conv_die "the entry '$MOVE_EFI_NEW' could not be deleted."
	old="$(move_efi_old_id "$1")"
	[ -n "$old" ] || conv_warn "there is no boot entry '$MOVE_EFI_OLD' that points at the old disk: to go back, choose the old disk in the firmware boot menu."
	order="$(move_efi_order)"
	for id in $(printf '%s' "$order" | tr ',' ' '); do
		[ "$id" != "$deb" ] && [ "$id" != "$old" ] || continue
		rest="$rest${rest:+,}$id"
	done
	want="$deb${old:+,$old}${rest:+,$rest}"
	efibootmgr -o "$want" >/dev/null || conv_die "BootOrder could not be set."
	[ "$(move_efi_order)" = "$want" ] || conv_die "BootOrder is not what was set ($(move_efi_order) instead of $want)."
	conv_note "BootOrder: $want (debian on the new ESP, then the old disk)"
}

move_efi_bootnext_old() { # record
	local old
	move_efi_need
	old="$(move_efi_old_id "$1")"
	[ -n "$old" ] || conv_die "there is no boot entry '$MOVE_EFI_OLD' that points at the old disk of this move: choose the old disk in the firmware boot menu. Nothing was changed."
	efibootmgr -n "$old" >/dev/null || conv_die "BootNext could not be set to the old disk."
}

# ---- the encrypted cut-over (T16) ----
# Before anything is stopped (cutover step 1): the packages of the unlock environment are downloaded into the run folder (not into the host's own apt
# cache and not into dpkg: `-o Dir::Cache::archives`), when the host does not have them. That proves apt, the mirror, the clock and the resolver
# work now, while nothing is stopped, instead of in the middle of the downtime; the downtime then installs from these files.
move_predownload_packages() {
	local dir
	[ "$L_MODE" = encrypted ] || return 0
	if dpkg-query -W -f='${Status}' dropbear-initramfs 2>/dev/null | grep -q 'install ok installed'; then return 0; fi
	dir="$(move_run_dir)/debs"
	mkdir -p "$dir"
	conv_say "downloading dropbear-initramfs now, so that the downtime needs no network"
	if ! { DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --download-only -y -qq --no-install-recommends -o "Dir::Cache::archives=$dir" dropbear-initramfs; }; then
		conv_die "dropbear-initramfs could not be downloaded (above): the unlock environment of the new disk needs it. Fix apt, the network or the clock and run cutover again. Nothing was stopped or changed."
	fi
	conv_note "dropbear-initramfs and what it needs are downloaded into $dir"
}

# Whether keyslot <n> of a LUKS2 device is in use: 0 yes, 1 no, 2 cannot tell (the dump does not run or has no key slot list).
move_keyslot_active() { # device slot
	local dump
	dump="$(cryptsetup luksDump -- "$1" 2>/dev/null)" || return 2
	case "$dump" in *"Keyslots:"*) ;; *) return 2 ;; esac
	printf '%s\n' "$dump" | awk -v s="$2:" '/^Keyslots:/ { k = 1; next } /^[^ \t]/ { k = 0 } k && $1 == s { f = 1 } END { exit !f }'
}
# keyslot 1 again, when the recovery key of `prepare` is gone (a reboot between prepare and the cut-over empties /run). Slot 1 is cleared first only when it is
# in use: a power cut between the clearing and the adding leaves it empty, and clearing an empty slot fails, so the rerun would be stuck for good.
move_recovery_remake() { # key file
	local hex passphrase dashed active=0
	hex="$(conv_recovery_key_hex)"
	passphrase="$(conv_recovery_passphrase "$hex")"
	[ "${#passphrase}" -eq 56 ] || conv_die "the recovery key could not be made."
	move_keyslot_active "$L_ROOT_PART" 1 || active=$?
	case "$active" in
	0) printf '%s' "$CONV_PASSWORD" | cryptsetup luksKillSlot --key-file=- -- "$L_ROOT_PART" 1 || conv_die "keyslot 1 of $L_ROOT_PART could not be cleared." ;;
	1) conv_note "keyslot 1 of $L_ROOT_PART is empty already (an earlier run was cut between clearing and adding it): it is filled with the new key" ;;
	*) conv_die "the key slots of $L_ROOT_PART cannot be read (cryptsetup luksDump). Nothing was changed on the old disk." ;;
	esac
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

# The number of records of a device (from MiB `skip`, 0 = from the start) that hold the token. A dd that fails, a dd that read less than there is to read
# and a grep that fails are failed checks, never "0 hits": a scan that saw nothing looks exactly like a clean one.
# grep -z: a record ends at a NUL, not at a newline. A discarded reserve or an empty /boot is zeros with no newline in tens of GiB; a plain grep -a would
# read that as one line into memory (measured: a 33 GiB partition kills it). The token has no NUL, so a record that holds it is found all the same.
# grep's own status is read apart: 0 = found, 1 = not found, anything else (2 = error, 137 = killed for memory) is not an answer.
move_raw_hits() { # device token [skip_mib]
	local dev="$1" token="$2" skip="${3:-0}" tmp flag n rc=0 size want got
	tmp="$(move_tmp_dir)"
	flag="$tmp/dd-failed"
	rm -f -- "$flag" "$tmp/dd-log"
	size="$(lsblk -bdno SIZE "$dev" | head -n 1 | tr -d '[:space:]')"
	[[ "$size" =~ ^[0-9]+$ ]] && [ "$size" -gt $((skip * 1048576)) ] ||
		conv_die "the leak check has nothing to read on $dev from MiB $skip (size: '$size' bytes). The old disk is unchanged; the new disk must not be used."
	want=$((size - skip * 1048576))
	# dd says on stderr how many bytes it copied (C locale: the word is "bytes")
	n="$({ LC_ALL=C dd "if=$dev" bs=1M "skip=$skip" 2>"$tmp/dd-log" || : >"$flag"; } | LC_ALL=C grep -a -z -c -F -- "$token")" || rc=$?
	[ ! -e "$flag" ] || conv_die "the leak check cannot read $dev. The old disk is unchanged; the new disk must not be used."
	case "$rc" in
	0 | 1) ;;
	*) conv_die "the leak check cannot scan $dev (grep exit $rc). The old disk is unchanged; the new disk must not be used." ;;
	esac
	got="$(awk '$2 == "bytes" { b = $1 } END { print b }' "$tmp/dd-log")"
	[ "$got" = "$want" ] || conv_die "the leak check read ${got:-none} of the $want bytes of $dev from MiB $skip. The old disk is unchanged; the new disk must not be used."
	printf '%s' "${n:-0}"
}

# The MiB at which the reserve of a disk begins: the end of the root partition in the layout.
move_reserve_start() { # disk mode
	move_layout "$(lsblk -bdno SIZE "$1" | head -n 1 | tr -d '[:space:]')" "$2" | sed -n 3p | awk '{ print $1 + $2 }'
}

# Where the last partition of a disk ends, in 512-byte sectors (lsblk gives START in sectors, -b gives SIZE in bytes). Nothing when there is none.
move_last_end() { # disk
	lsblk -bnro NAME,TYPE,START,SIZE "$1" 2>/dev/null | awk '$2 == "part" { e = $3 + $4 / 512; if (e > m) m = e } END { if (m) printf "%.0f", m }' || true
}

# The leak check after the final pass and the chroot work: the canary (a token the run folder carried through rsync) must be in the new root through the
# mapping, and nowhere on the parts that are readable without the password: the ESP, /boot and the reserve at the end. (The ciphertext of the root is
# not scanned: it would be a read of the whole disk inside the downtime.)
move_leak_check() { # newroot
	local root="$1" token n part end_mib disk last
	disk="$(conv_parent_disk "$L_ROOT_PART")"
	[ "$(conv_lsfield TYPE "$disk")" = disk ] ||
		conv_die "the leak check cannot name the disk of $L_ROOT_PART (it got $disk, which is not a disk). The old disk is unchanged; the new disk must not be used."
	# the raw read below sees the disk, not the page cache: what the copy and the chroot work wrote must be on it
	sync
	token="$(cat "$(move_run_dir)/canary" 2>/dev/null || true)"
	[ -n "$token" ] || conv_die "the canary of the leak check is missing from $MOVE_RUN_DIR (copy plants it). Run copy again."
	n="$(grep -c -F -- "$token" "$root/var/lib/neo-move/canary" 2>/dev/null || true)"
	[ "${n:-0}" -ge 1 ] || conv_die "the canary did not arrive in the new root through the mapping: the copy is not what it should be. The old disk is unchanged."
	for part in "$L_ESP_PART" "$L_BOOT_PART"; do
		n="$(move_raw_hits "$part" "$token")"
		[ "$n" = 0 ] || conv_die "LEAK: the canary is on $part, which is readable without the password. The old disk is unchanged; the new disk must not be used."
	done
	end_mib="$(move_reserve_start "$disk" "$L_MODE")"
	# the area that is read is the whole rest of the disk behind the last partition: it starts where that one ends (and move_raw_hits reads to the end)
	last="$(move_last_end "$disk")"
	[ "$last" = "$((end_mib * 2048))" ] ||
		conv_die "the reserve of $disk (from MiB $end_mib) does not start where the last partition ends (sector ${last:-unknown}). The old disk is unchanged; the new disk must not be used."
	# said before the scan: a log shows what was looked at, not only what was found
	conv_note "leak check: reading the ESP $L_ESP_PART, /boot $L_BOOT_PART and the reserve of $disk from MiB $end_mib"
	n="$(move_raw_hits "$disk" "$token" "$end_mib")"
	# the checksum names the token that was looked for without printing it: a proof run compares it with the one it planted
	conv_note "leak check: $n record(s) with the canary (cksum $(printf '%s' "$token" | cksum | cut -d' ' -f1)) in the reserve of $disk"
	[ "$n" = 0 ] || conv_die "LEAK: the canary is in the reserve at the end of $disk. The old disk is unchanged; the new disk must not be used."
	rm -f -- "$root/var/lib/neo-move/canary"
	conv_note "leak check: the canary is in the new root (through the mapping) and not on the ESP, /boot or the reserve"
}

# Printed once: the recovery key, with what to do next. Then the file on the tmpfs is shredded.
move_show_recovery_key() {
	local f key
	f="$(mp "$MOVE_TMP")/recovery-key"
	if [ ! -s "$f" ]; then
		# the file lives in /run (RAM): it is gone after a print AND after a reboot or a power cut between the records and the print. The second case
		# means the key was NOT shown. The copy in the new root (written before the records) is the one to read.
		conv_warn "the recovery key is not on this screen any more. If it was shown above, you have it. If the power was cut before it was shown, it was not: it is in the new root, so after the unlock run  sudo neo-unlock recovery-kit  on the new disk to see it (also at /etc/neo/preboot/recovery/recovery-key, root only). Do not erase the old disk before you have it."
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
