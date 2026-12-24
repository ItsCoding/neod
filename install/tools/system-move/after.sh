#!/usr/bin/env bash
# shellcheck disable=SC2034
# boot-new, finish and way-back: what happens after the cut-over. Sourced.
#
# boot-new     old disk, state superseded: the firmware entries again, the next boot (once) is the new disk. Safe to repeat.
# finish       new disk, state trial: proves the new disk really is what runs (verify.sh, the unlock environment on an encrypted host, every VM and
#              Compose project that ran before), makes the new disk the permanent boot, and keeps the old disk as the way back for MOVE_KEEP_DAYS days.
# way-back     new disk (trial or kept): the next boot (once) is the old disk. Old disk: takes the held-back system into use again.
#
# What a power cut leaves: finish writes the firmware first and the record last, so a cut leaves state trial and finish can run again; way-back on the
# old disk removes the hold-back first and the record second, so a cut leaves the system usable and way-back --confirm can run again.

# the record of this system: AFTER_REC AFTER_ROLE AFTER_STATE AFTER_MODE
move_after_record() {
	AFTER_REC="$(mp "$MOVE_RECORD")"
	[ -f "$AFTER_REC" ] || conv_die "no move is recorded on this system (move.sh status). Nothing was changed."
	AFTER_ROLE="$(move_record_get "$AFTER_REC" role || true)"
	AFTER_STATE="$(move_record_get "$AFTER_REC" state || true)"
	AFTER_MODE="$(move_record_get "$AFTER_REC" mode || true)"
	[ -n "$AFTER_ROLE" ] && [ -n "$AFTER_STATE" ] || conv_die "$MOVE_RECORD cannot be read."
}

# the partition that holds / (for an opened volume, the partition under it), as a device
move_root_partition() {
	local dev part
	dev="$(findmnt -no SOURCE / 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
	[ -n "$dev" ] || return 1
	part="$(move_inverse_first part "$dev")"
	case "$part" in /dev/*) printf '%s' "$part" ;; *) return 1 ;; esac
}

# this system must run from the disk and the root partition the record names as the new ones
move_need_new_disk() { # record
	local disk part want got
	disk="$(move_root_disk 2>/dev/null || true)"
	# shellcheck disable=SC2015
	[ -n "$disk" ] && move_disk_matches "$disk" "$1" target ||
		conv_die "the disk that / is on (${disk:-unknown}) is not the new disk of the record (serial $(move_record_get "$1" target.serial || true)). Nothing was changed."
	part="$(move_root_partition || true)"
	want="$(move_record_get "$1" target.partUuids | awk -F, '{ print tolower($3) }')"
	got="$(conv_lsfield PARTUUID "$part" | tr 'A-F' 'a-f')"
	[ -n "$want" ] && [ -n "$part" ] && [ "$got" = "$want" ] ||
		conv_die "the partition that / is on (${part:-unknown}) is not the root partition the record names for the new disk. Nothing was changed."
}

# the ESP of the new disk of the record, checked: a /dev name of an earlier boot may belong to another disk now (two NVMe drives can swap theirs)
move_new_esp() { # record
	local to esp
	to="$(move_record_get "$1" target.path)"
	conv_block_device "$to" "the new disk"
	move_disk_matches "$to" "$1" target ||
		conv_die "$to is not the new disk of the record (serial $(move_record_get "$1" target.serial)). It may carry another name now: move.sh devices lists the disks. Nothing was changed."
	esp="$(move_partdev "$to" 1)"
	[ "$(conv_lsfield PARTLABEL "$esp")" = neo-efi ] || conv_die "$esp is not the ESP of the new disk (label neo-efi). Nothing was changed."
	printf '%s' "$esp"
}

# ---- boot-new ----
cmd_boot_new() {
	local esp
	move_after_record
	[ "$AFTER_ROLE" = source ] || conv_die "boot-new runs on the old disk; this system is on the $AFTER_ROLE side (move.sh status)."
	[ "$AFTER_STATE" = superseded ] || conv_die "the record says the state is $AFTER_STATE: boot-new needs a finished cut-over (move.sh status says which step is next)."
	esp="$(move_new_esp "$AFTER_REC")" || exit 1
	move_efi_entries "$esp"
	conv_say "the next boot (once) is the new disk. Reboot now: sudo reboot"
	if [ "$AFTER_MODE" = encrypted ]; then
		conv_note "the box stops at the unlock page: unlock at the panel address, with ssh -p 2222, or at the console."
	fi
	conv_note "if the new disk does not come up, the next boot after that is this old disk again."
}

# ---- finish ----
# the VMs and Compose projects named in running.env that do not run now
move_not_running() { # running.env
	local vms projects v p missing="" runv runp
	vms="$(conv_env_get "$1" VMS)"
	projects="$(conv_env_get "$1" PROJECTS)"
	runv="$(conv_running_vms)"
	runp="$(docker ps --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null | sort -u || true)"
	local old_ifs="$IFS"
	IFS=,
	for v in $vms; do
		[ -n "$v" ] || continue
		grep -qxF -- "$v" <<<"$runv" || missing="$missing${missing:+ }vm:$v" # no pipe: pipefail and grep's early end
	done
	for p in $projects; do
		[ -n "$p" ] || continue
		grep -qxF -- "$p" <<<"$runp" || missing="$missing${missing:+ }stack:$p"
	done
	IFS="$old_ifs"
	printf '%s' "$missing"
}

cmd_finish() {
	local fin keep cut missing n accepted="" item left="" running
	move_after_record
	case "$AFTER_ROLE/$AFTER_STATE" in
	target/trial) ;;
	target/kept)
		conv_say "this move is finished already. The old disk stays the way back until $(conv_utc $(($(move_record_get "$AFTER_REC" keepUntil) / 1000)))."
		return 0
		;;
	source/*) conv_die "finish runs on the new disk; this is the old disk (move.sh status). Nothing was changed." ;;
	*) conv_die "the record says $AFTER_ROLE/$AFTER_STATE: finish needs the new disk in its trial. Nothing was changed." ;;
	esac
	move_need_new_disk "$AFTER_REC"
	conv_say "step 1: verify.sh"
	bash "$INSTALL/verify.sh" || conv_die "verify.sh found problems (above). The new disk stays in its trial; fix them and run finish again. Nothing was changed."
	if [ "$AFTER_MODE" = encrypted ]; then
		conv_say "step 2: the unlock environment"
		neo-preboot check || conv_die "neo-preboot check found problems (above). Nothing was changed."
		# shellcheck disable=SC2015
		[ -e "$(mp /run/neo-preboot/opened)" ] && cat "$(mp /run/neo-preboot/opened)" >/dev/null 2>&1 ||
			conv_die "/run/neo-preboot/opened is missing: this boot was not unlocked by the unlock environment (a manual open does not prove it works). Reboot, unlock at the page, and run finish again. Nothing was changed."
	fi
	conv_say "step 3: the machines and stacks of before the move"
	running="$(mp /var/lib/neo-move/running.env)"
	[ -f "$running" ] || conv_die "there is no $running: the list of what ran before the move is missing. Nothing was changed."
	missing="$(move_not_running "$running")"
	if [ -n "$missing" ]; then
		for item in $missing; do
			case ",$MOVE_ACCEPT_MISSING," in *",${item#*:},"*) accepted="$accepted $item" ;; *) left="$left $item" ;; esac
		done
		[ -z "$left" ] || conv_die "these ran before the move and do not run now:$left. Start them (or accept that they stay off with --accept-missing NAME,NAME) and run finish again. Nothing was changed."
		conv_warn "not running, accepted by you:$accepted"
	fi
	conv_confirm "finish the move" "Next: the new disk becomes the permanent boot (the firmware entry 'debian' on its ESP, plus the fallback path), and the old disk
$(move_record_get "$AFTER_REC" source.path || true) (serial $(move_record_get "$AFTER_REC" source.serial || true)) stays as the way back for $MOVE_KEEP_DAYS days.
Way back: move.sh way-back."
	conv_say "step 4: the boot entries"
	move_efi_finish "$AFTER_REC"
	cut="$(move_record_get "$AFTER_REC" cutoverAt || true)"
	fin="$(move_epoch_ms)"
	keep=$((fin + MOVE_KEEP_DAYS * 86400 * 1000))
	move_record_derive "$AFTER_REC" "$(mp "")" target kept "$cut" "$fin" "$keep"
	n="$(conv_utc $((keep / 1000)))"
	conv_say "the move is finished. The old disk stays the way back until $n."
	conv_note "after that date: Disk > Drives > Erase the old system disk."
}

# ---- way-back ----
# On the old disk: BootOrder with the old disk first, the rest as it was; the trial's BootNext and its entry `neod new disk` are gone (a later move makes
# its own, and this one would only ever name a partition that the next prepare replaces).
move_efi_old_first() {
	local old esp order want="" id
	# the old disk is already in use again here: a firmware that does not answer must not stop its units from starting
	if ! efibootmgr -v >/dev/null 2>&1; then
		conv_warn "efibootmgr does not work here: BootOrder is as it was. Choose the old disk in the firmware boot menu at the next boot."
		return 0
	fi
	efibootmgr -N >/dev/null 2>&1 || true
	move_efi_delete_all "$MOVE_EFI_NEW" || conv_warn "the boot entry '$MOVE_EFI_NEW' could not be deleted"
	esp="$(conv_lsfield PARTUUID "$(findmnt -no SOURCE /boot/efi | head -n 1 | tr -d '[:space:]')" | tr 'A-F' 'a-f')"
	old="$(move_efi_id_on "$MOVE_EFI_OLD" "${esp:-unknown}")"
	if [ -z "$old" ]; then
		conv_warn "there is no boot entry '$MOVE_EFI_OLD' that points at this disk: choose this disk in the firmware boot menu if the next boot is another one"
		return 0
	fi
	order="$(move_efi_order)"
	for id in $(printf '%s' "$order" | tr ',' ' '); do
		[ "$id" = "$old" ] || want="$want,$id"
	done
	efibootmgr -o "$old$want" >/dev/null || conv_die "BootOrder could not be set."
	conv_note "BootOrder: $old$want (the old disk first)"
}

# the held units start again, in the order of the list (enabled ones only: the others are started by what needs them)
move_start_held() {
	local unit _flag vm vms
	# shellcheck source=/dev/null
	. "$INSTALL/state-lock/rewire.sh"
	while read -r unit _flag; do
		case "$unit" in '' | '#'*) continue ;; esac
		neo_unit_installed "$unit" || continue
		systemctl is-enabled --quiet -- "$unit" 2>/dev/null || continue
		systemctl start -- "$unit" || conv_warn "$unit could not be started; start it by hand"
	done <"$INSTALL/state-lock/units.list"
	vms="$(conv_env_get "$(mp /var/lib/neo-move/running.env)" VMS 2>/dev/null || true)"
	local old_ifs="$IFS"
	IFS=,
	for vm in $vms; do
		[ -n "$vm" ] || continue
		virsh start "$vm" >/dev/null 2>&1 || conv_warn "the VM $vm could not be started; start it in neo"
	done
	IFS="$old_ifs"
}

cmd_way_back() {
	local from to cut
	move_after_record
	from="$(move_record_get "$AFTER_REC" source.path)"
	to="$(move_record_get "$AFTER_REC" target.path)"
	case "$AFTER_ROLE/$AFTER_STATE" in
	target/trial | target/kept)
		conv_confirm "go back to the old disk" "Next: the next boot (once) is the old disk $from (serial $(move_record_get "$AFTER_REC" source.serial)). This new disk $to (serial $(move_record_get "$AFTER_REC" target.serial)) stays as it is.
What changed on this system since the cut-over is NOT on the old disk: the old disk has the state of the cut-over.
On the old disk run: move.sh way-back --confirm"
		move_efi_bootnext_old "$AFTER_REC"
		conv_say "the next boot (once) is the old disk. Reboot now: sudo reboot"
		;;
	source/superseded | source/way-back)
		if [ "$MOVE_CONFIRM" != 1 ]; then
			conv_die "this is the old disk, held back since the cut-over. To use it again (what changed on the new disk since is lost): move.sh way-back --confirm. Nothing was changed."
		fi
		conv_confirm "use the old disk again" "Next: this old disk $from (serial $(move_record_get "$AFTER_REC" source.serial)) is taken into use again: the hold-back goes, neod, Docker and the VMs start.
The new disk $to (serial $(move_record_get "$AFTER_REC" target.serial)) is no longer the system; what changed on it since the cut-over is not here."
		conv_holdback_remove "$(mp "")" "$MOVE_HOLDBACK_DROPIN"
		rm -f -- "$(mp "$MOVE_SUPERSEDED")"
		sync
		cut="$(move_record_get "$AFTER_REC" cutoverAt || true)"
		move_record_derive "$AFTER_REC" "$(mp "")" source way-back "$cut" "$(move_epoch_ms)"
		move_efi_old_first
		conv_say "starting the held units"
		systemctl daemon-reload || true
		move_start_held
		conv_say "this old disk is the system again."
		conv_note "the new disk still carries the copy and its own record: erase it before you try again (move.sh prepare --redo)."
		;;
	*) conv_die "the record says $AFTER_ROLE/$AFTER_STATE: there is nothing to go back from (move.sh status). Nothing was changed." ;;
	esac
}
