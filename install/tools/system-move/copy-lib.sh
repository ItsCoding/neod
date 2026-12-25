#!/usr/bin/env bash
# shellcheck disable=SC2034
# move.sh copy and the pieces the cut-over reuses: mounting the new disk, the two rsync passes, the manifest, the downtime estimate. Sourced.
#
# The new root is mounted at $MOVE_MNT/root with /boot (p2) at .../root/boot and the ESP (p1) at .../root/boot/efi. In an encrypted move the root is
# the opened volume $MOVE_MAPPER: the only rsync destinations are $MOVE_MNT/root (the mapper) and $MOVE_MNT/root/boot (p2, which receives only files of
# the source's /boot). The old ESP is never copied: the new one is made fresh by grub-install.

MOVE_TARGET_MOUNTED=0
MOVE_MAPPER_OPENED=0
# layout.env, read by move_load_layout
L_MODE="" L_ESP_PART="" L_BOOT_PART="" L_ROOT_PART="" L_ESP_UUID="" L_BOOT_UUID="" L_ROOT_UUID=""
L_ESP_PARTUUID="" L_BOOT_PARTUUID="" L_ROOT_PARTUUID="" L_TAILSCALE=""

move_load_layout() {
	local f
	f="$(move_run_dir)/layout.env"
	[ -f "$f" ] || conv_die "there is no $f: run prepare first."
	L_MODE="$(conv_env_get "$f" MODE)"
	L_ESP_PART="$(conv_env_get "$f" ESP_PART)"
	L_BOOT_PART="$(conv_env_get "$f" BOOT_PART)"
	L_ROOT_PART="$(conv_env_get "$f" ROOT_PART)"
	L_ESP_UUID="$(conv_env_get "$f" ESP_UUID)"
	L_BOOT_UUID="$(conv_env_get "$f" BOOT_UUID)"
	L_ROOT_UUID="$(conv_env_get "$f" ROOT_UUID)"
	L_ESP_PARTUUID="$(conv_env_get "$f" ESP_PARTUUID)"
	L_BOOT_PARTUUID="$(conv_env_get "$f" BOOT_PARTUUID)"
	L_ROOT_PARTUUID="$(conv_env_get "$f" ROOT_PARTUUID)"
	L_TAILSCALE="$(conv_env_get "$f" TAILSCALE)"
	case "$L_MODE" in encrypted | plain) ;; *) conv_die "$f names the mode '$L_MODE'." ;; esac
	# shellcheck disable=SC2015
	conv_device_name_ok "$L_ESP_PART" && conv_device_name_ok "$L_BOOT_PART" && conv_device_name_ok "$L_ROOT_PART" ||
		conv_die "$f names a device that is not a Linux partition."
}

move_root_mnt() { mp "$MOVE_MNT/root"; }
move_root_dev() { # the device the new root's file system is on
	if [ "$L_MODE" = encrypted ]; then mp "/dev/mapper/$MOVE_MAPPER"; else printf '%s' "$L_ROOT_PART"; fi
}

# A run that was killed (SIGKILL, the OOM killer: no trap runs) with the new root still mounted leaves it mounted, with the chroot's binds on top. Mounting the
# root again would stack a second mount over it: the stale binds would sit invisible below, the unmounts at the end would take the top layer only, and
# `cryptsetup close` would fail. So what is mounted is unbound and unmounted first (and the volume, still open, is closed with the run's own at the end).
move_clear_stale_target() {
	local root sub n
	root="$(move_root_mnt)"
	if mountpoint -q "$root" 2>/dev/null; then
		conv_warn "the new root is still mounted from an earlier run that was killed: it is unmounted first"
		if declare -F move_chroot_clear_stale >/dev/null; then move_chroot_clear_stale "$root"; fi
		for sub in /boot/efi /boot ""; do
			n=0
			while mountpoint -q "$root$sub" 2>/dev/null; do
				umount "$root$sub" || conv_die "$root$sub is still mounted from an earlier run and cannot be unmounted (busy?). The old disk is unchanged; unmount it or reboot, then run this again."
				n=$((n + 1))
				[ "$n" -lt 8 ] || conv_die "$root$sub is mounted more than seven times over: unmount it by hand or reboot."
			done
		done
	fi
	# the volume of a killed run may be open with nothing mounted from it: this run closes it at the end
	if [ "$L_MODE" = encrypted ] && [ -e "$(mp "/dev/mapper/$MOVE_MAPPER")" ]; then MOVE_MAPPER_OPENED=1; fi
}

# The checks refuse a new disk that is mounted or held, so what a killed run left is released BEFORE them (copy and cutover). Only the move's own mount
# point and mapper are touched, and the lock of move.sh says that no other run is using them.
move_release_leftovers() { # encrypted|plain
	L_MODE="$1"
	move_clear_stale_target
	move_umount_target
}

# move_mount_target: encrypted: asks the password once (CONV_PASSWORD stays in this process) and opens the volume; then root, /boot and the ESP.
move_mount_target() {
	local root
	root="$(move_root_mnt)"
	move_clear_stale_target
	if [ "$L_MODE" = encrypted ]; then
		if [ -z "${CONV_PASSWORD:-}" ]; then conv_ask_password "Password of the new disk's volume (the one you set in prepare): "; fi
		if [ ! -e "$(mp "/dev/mapper/$MOVE_MAPPER")" ]; then
			conv_luks_open "$L_ROOT_PART" "$MOVE_MAPPER" --allow-discards || conv_die "the volume on $L_ROOT_PART does not open (wrong password?). Nothing was copied."
			MOVE_MAPPER_OPENED=1
		fi
	fi
	mkdir -p "$root"
	mount "$(move_root_dev)" "$root" || conv_die "the new root cannot be mounted."
	MOVE_TARGET_MOUNTED=1
	mkdir -p "$root/boot"
	mount "$L_BOOT_PART" "$root/boot" || conv_die "the new /boot cannot be mounted."
	mkdir -p "$root/boot/efi"
	mount "$L_ESP_PART" "$root/boot/efi" || conv_die "the new ESP cannot be mounted."
}

move_umount_target() {
	local root
	# nothing may stay mounted below the new root when it is unmounted (safe to call when nothing is bound)
	if declare -F move_chroot_unbind >/dev/null; then move_chroot_unbind; fi
	[ "$MOVE_TARGET_MOUNTED" = 1 ] || [ "$MOVE_MAPPER_OPENED" = 1 ] || return 0
	root="$(move_root_mnt)"
	if [ "$MOVE_TARGET_MOUNTED" = 1 ]; then
		sync
		mountpoint -q "$root/boot/efi" 2>/dev/null && { umount "$root/boot/efi" || true; }
		mountpoint -q "$root/boot" 2>/dev/null && { umount "$root/boot" || true; }
		mountpoint -q "$root" 2>/dev/null && { umount "$root" || true; }
		MOVE_TARGET_MOUNTED=0
	fi
	if [ "$MOVE_MAPPER_OPENED" = 1 ] && [ -e "$(mp "/dev/mapper/$MOVE_MAPPER")" ]; then
		cryptsetup close "$MOVE_MAPPER" || conv_warn "the volume $MOVE_MAPPER stays open; close it with cryptsetup close $MOVE_MAPPER"
	fi
	MOVE_MAPPER_OPENED=0
}

# the swap files named in the fstab (a copied swapfile would copy stale memory)
move_swapfiles() {
	[ -f "$(mp /etc/fstab)" ] || return 0
	awk '$1 !~ /^#/ && NF >= 3 && $3 == "swap" && $1 ~ /^\// { print $1 }' "$(mp /etc/fstab)"
}

# what the manifest does not hash: the folders the first rsync leaves out, and the swap files
move_volatile() {
	local f out="$MOVE_VOLATILE"
	while read -r f; do
		[ -n "$f" ] || continue
		out="$out $f"
	done < <(move_swapfiles)
	printf '%s' "$out"
}

# The filters of the first rsync, as one argument per line. /boot goes in its own pass (the source's /boot may be a folder or a partition); the
# run folder stays on the old root except for the canary of the leak check; the record and the marker never travel.
move_system_filters() {
	local f
	printf '%s\n' --exclude=/boot/\* \
		--include=/var/lib/neo-move/ --include=/var/lib/neo-move/canary --exclude=/var/lib/neo-move/\* \
		--exclude=/etc/neo/system-move.json --exclude=/etc/neo/system-move-superseded \
		--exclude="$MOVE_MNT" --exclude=/run/neo-move
	while read -r f; do
		[ -n "$f" ] || continue
		printf '%s\n' "--exclude=$f"
	done < <(move_swapfiles)
}

# The flags of every rsync of the move, the copy passes and the verify's dry run alike: -x keeps each of them to the one file system it was told to
# copy, so /proc, /sys, /dev, /run and the NAS shares are not walked by any of them.
MOVE_RSYNC_BASE=(-aHAX -x --numeric-ids --sparse)

# rsync of one pass; exit 24 (files vanished while copying: logs, temp files) is not an error
move_rsync() { # delete(0|1) source dest filters...
	local delete="$1" src="$2" dst="$3" rc=0
	shift 3
	local flags=("${MOVE_RSYNC_BASE[@]}")
	[ "$delete" != 1 ] || flags+=(--delete)
	rsync "${flags[@]}" "$@" -- "$src" "$dst" || rc=$?
	if [ "$rc" -ne 0 ] && [ "$rc" -ne 24 ]; then
		conv_die "rsync of $src failed (exit $rc). Nothing on the old disk was changed."
	fi
}

# move_sync_system <delete 0|1>: / to the new root, then /boot to the new /boot
move_sync_system() {
	local delete="$1" root filters=() line
	root="$(move_root_mnt)"
	while IFS= read -r line; do filters+=("$line"); done < <(move_system_filters)
	move_rsync "$delete" "$(mp /)" "$root/" "${filters[@]}"
	move_rsync "$delete" "$(mp /boot)/" "$root/boot/" --exclude=/efi/\*
}

# the canary of the leak check (encrypted): a random token in the run folder, copied by rsync like any file of the system
move_plant_canary() {
	local f
	f="$(move_run_dir)/canary"
	[ -s "$f" ] && return 0
	( umask 077; printf 'neo-move-canary-%s\n' "$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')" >"$f" )
}

move_manifest_build() { # base outfile
	bash "$TOOLS/manifest.sh" build --base "$1" --list "$MOVE_HOME/root.list" --volatile "$(move_volatile)" >"$2"
}

# ---- the downtime estimate (D8) ----
# VM shutdown allowance (120 s when a VM runs, at most 180 s) + 1.2 x pass 1b + the manifest of the source + the manifest of the target + 300 s
# (boot loader, reboot, unlock), printed as a range of -25 % / +25 %.
move_estimate() {
	local f pass1b src dst vms est vm low high v
	f="$(move_run_dir)/timings.env"
	[ -f "$f" ] || return 0
	pass1b="$(conv_env_get "$f" PASS1B_S)"
	src="$(conv_env_get "$f" MANIFEST_SRC_S)"
	dst="$(conv_env_get "$f" MANIFEST_DST_S)"
	vms="$(conv_env_get "$f" VMS)"
	for v in "$pass1b" "$src" "$dst" "$vms"; do
		[[ "$v" =~ ^[0-9]+$ ]] || { conv_warn "$f holds a value that is not a number: no estimate."; return 1; }
	done
	vm=0
	[ "$vms" -eq 0 ] || vm=120
	est=$((vm + pass1b * 12 / 10 + src + dst + 300))
	low=$((est * 75 / 100))
	high=$((est * 125 / 100))
	conv_note "estimated downtime of the cut-over: about $(((est + 59) / 60)) minutes ($(((low + 59) / 60)) to $(((high + 59) / 60)) minutes), measured on the live copy"
}

cmd_copy() {
	local rec role state from to mode
	rec="$(mp "$MOVE_RECORD")"
	[ -f "$rec" ] || conv_die "no move has been prepared here: run prepare first. Nothing was changed."
	role="$(move_record_get "$rec" role || true)"
	state="$(move_record_get "$rec" state || true)"
	[ "$role" = source ] || conv_die "copy runs on the old disk; the record says this is the $role side."
	case "$state" in
	preparing | copied) ;;
	*) conv_die "the record says the state is $state: copy is not the next step (move.sh status says which is)." ;;
	esac
	from="$(move_record_get "$rec" source.path)"
	to="$(move_record_get "$rec" target.path)"
	mode="$(move_record_get "$rec" mode)"
	[ "$mode" != encrypted ] || move_need_cryptsetup
	move_release_leftovers "$mode"
	conv_say "step 1: the checks"
	move_check "$from" "$to" "$mode" copy || conv_die "the checks found problems (above). Nothing was copied."
	move_load_layout
	[ "$L_MODE" = "$mode" ] || conv_die "layout.env says $L_MODE and the record says $mode. Run prepare --redo."
	move_make_run_dir
	[ "$mode" != encrypted ] || move_plant_canary
	conv_say "step 2: mounting the new disk"
	move_mount_target
	local t0 t1 t2 t3 t4 pass1 pass1b msrc mdst
	conv_say "step 3: pass 1, while everything runs"
	t0=$SECONDS
	move_sync_system 0
	t1=$SECONDS
	conv_say "step 4: pass 1b (the same copy again, timed: the best predictor of the cut-over)"
	move_sync_system 0
	t2=$SECONDS
	conv_say "step 5: the manifest of this system, and of the copy (timed)"
	# Both manifests only time the cut-over's own (nothing reads the live one): a file that changes or vanishes under a running system must not end the
	# copy. The cut-over builds them again with neod stopped and fails on any difference.
	move_manifest_build "$(mp /)" "$(move_run_dir)/manifest.live.tsv" ||
		conv_warn "the manifest of the running system could not be finished (a file changed while it was read): the estimate is less exact; the cut-over reads it again with everything stopped"
	t3=$SECONDS
	move_manifest_build "$(move_root_mnt)" /dev/null ||
		conv_warn "the manifest of the copy could not be finished: the estimate is less exact"
	t4=$SECONDS
	pass1=$((t1 - t0))
	pass1b=$((t2 - t1))
	msrc=$((t3 - t2))
	mdst=$((t4 - t3))
	{
		printf 'PASS1_S=%s\nPASS1B_S=%s\nMANIFEST_SRC_S=%s\nMANIFEST_DST_S=%s\n' "$pass1" "$pass1b" "$msrc" "$mdst"
		printf 'ROOT_KIB=%s\n' "$(df -kP "$(mp /)" | awk 'NR == 2 { print $3 }')"
		printf 'VMS=%s\nAT=%s\n' "$(conv_running_vms | wc -l | tr -d '[:space:]')" "$(conv_now)"
	} >"$(move_run_dir)/timings.env.new"
	mv -f "$(move_run_dir)/timings.env.new" "$(move_run_dir)/timings.env"
	move_record_derive "$rec" "$(mp "")" source copied
	move_umount_target
	conv_say "the copy is a snapshot of this moment: nothing was stopped. Next: move.sh cutover (stops neod for a few minutes)."
	move_estimate || true
}
