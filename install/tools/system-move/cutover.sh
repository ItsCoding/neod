#!/usr/bin/env bash
# shellcheck disable=SC2034
# move.sh cutover: stop, copy the rest, verify, put the boot chain on the new disk, hold the old system back, and show the recovery key once. Sourced.
#
# What a power cut leaves, step by step (each is proven in tests/unit-scripts/system-move-cutover.test.ts):
#   1 the checks and the typed phrase      nothing changed
#   2 the VMs and units are stopped        the old disk boots as before; run cutover again
#   3 the final copy                       the same
#   4 verify                               the same
#   5 the encrypted config and boot chain  the same (nothing on the old disk was written but the run folder)
#   6 the records, then the old root is held back (drop-ins first, then the marker, then the record)
#                                          the old disk boots held back; status says move.sh boot-new
#   7 the boot entries, the recovery key   cutover again finishes steps 7 and 8 (the key is shown only if it was not yet)
# The script never reboots by itself.

# The VMs and Compose projects that run now: `finish` checks that they run on the new disk too. With neod down and a list already there, an earlier run
# was killed in the downtime: what it stopped does not run now, so its list is the one that counts.
move_save_running() { # file
	local vm project vms="" projects=""
	if [ -f "$1" ] && ! systemctl is-active --quiet neo.service; then
		conv_note "neod is not running: the list of what ran before, written by an earlier run, is kept"
		return 0
	fi
	while read -r vm; do
		[ -n "$vm" ] || continue
		if [[ "$vm" =~ ^[A-Za-z0-9._-]+$ ]]; then vms="$vms${vms:+,}$vm"; else conv_warn "the VM '$vm' has a name that finish cannot check: it is not in the list"; fi
	done < <(conv_running_vms)
	while read -r project; do
		[ -n "$project" ] || continue
		if [[ "$project" =~ ^[A-Za-z0-9._-]+$ ]]; then projects="$projects${projects:+,}$project"; fi
	done < <(docker ps --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null | sort -u || true)
	printf 'VMS=%s\nPROJECTS=%s\n' "$vms" "$projects" >"$1.new"
	mv -f "$1.new" "$1"
}

# The armed timers that are not already in the list. A timer starts its job in the middle of the downtime: on Debian 13 apt-listchanges.timer runs a service
# that rewrites /var/lib/apt and switches the timer's own link off, between the final copy and the manifest, and the cut-over then refused (found by the QEMU
# proof E4 and D10). So the timers are stopped with the units, first, and armed again if the cut-over does not get through.
move_active_timers() { # units
	local t
	while read -r t _; do
		case "$t" in *.timer) case " $1 " in *" $t "*) ;; *) printf '%s ' "$t" ;; esac ;; esac
	done < <(systemctl list-units --type=timer --state=active --plain --no-legend 2>/dev/null || true)
}

# The checksummed dry run of one copied file system: it must list nothing. It takes the flags of the copy (MOVE_RSYNC_BASE, with -x) so it walks only what
# the copy walked, and it fails when rsync itself fails (read error, killed, a mount that went away): the status of rsync is read apart from the
# differences it lists, never hidden behind the filter. Exit 24 (a file vanished) is the one status that is not a failure. Prints the differences;
# returns 1 and prints the failure when rsync failed.
move_dry_run() { # source dest filters...
	local src="$1" dst="$2" out rc=0
	shift 2
	out="$(rsync "${MOVE_RSYNC_BASE[@]}" -n --checksum --delete --itemize-changes "$@" -- "$src" "$dst")" || rc=$?
	if [ "$rc" -ne 0 ] && [ "$rc" -ne 24 ]; then
		printf 'rsync failed (exit %s)\n' "$rc"
		return 1
	fi
	# a folder whose time changed is not a difference in content (the run folder gets files while this runs)
	printf '%s\n' "$out" | grep -Ev '^\.d\.\.t\.{6} ' || true
}

# The verification of the final copy: the manifest of the stopped system against the new root (it hashes every file of both sides), and for /boot,
# which the manifest does not cover, the checksummed dry run. One retry of the manifest with the paths it names (rsync's quick check cannot see a file
# that kept size and time). The root has no second whole-system checksum pass: that would read both disks in full again, outside the downtime estimate.
move_verify_copy() { # manifest
	local manifest="$1" root diff n out
	root="$(move_root_mnt)"
	diff="$(mktemp)"
	if ! bash "$TOOLS/manifest.sh" verify --base "$root" --list "$MOVE_HOME/root.list" --manifest "$manifest" --volatile "$(move_volatile)" --diff-out "$diff"; then
		n="$(conv_sync_named "$diff" "$(mp "")" "$root" | tail -n 1 || true)"
		if [ "${n:-0}" -gt 0 ]; then
			conv_drop_caches
			bash "$TOOLS/manifest.sh" verify --base "$root" --list "$MOVE_HOME/root.list" --manifest "$manifest" --volatile "$(move_volatile)" ||
				{ rm -f "$diff"; return 1; }
		else
			rm -f "$diff"
			return 1
		fi
	fi
	rm -f "$diff"
	# /efi itself is left out, not only what is in it: it is the mount point of the ESP, and its permissions come from the mount options (the old
	# ESP is mounted with a mask, the new one on the copy is not) and cannot be set on vfat
	if ! out="$(move_dry_run "$(mp /boot)/" "$root/boot/" --exclude=/efi)" || [ -n "$out" ]; then
		printf 'the copy still differs from the system (rsync --checksum --dry-run of /boot):\n%s\n' "$(printf '%s\n' "$out" | head -n 20)" >&2
		return 1
	fi
}

# The empty mount folders of data disks (/srv/disks/disk1 to disk8, tools/data-disk-folders.sh) are immutable, so that nothing is written to the system disk
# in the place of a disk that is away. rsync does not carry that flag, and neod uses no data disk at a folder without it. After the last pass and its
# verification: a protected folder takes no change. A folder that holds something, or is a link, is left as it is.
move_protect_disk_folders() { # root
	local dir n
	for n in 1 2 3 4 5 6 7 8; do
		dir="$1/srv/disks/disk$n"
		[ -d "$dir" ] && [ ! -L "$dir" ] && [ -z "$(ls -A -- "$dir")" ] || continue
		chattr +i -- "$dir" 2>/dev/null ||
			conv_warn "/srv/disks/disk$n on the new disk could not be protected: neod will not use a data disk there until the neod installer has run on the new system"
	done
}

# the old root is held back: drop-ins for the installed units, then the marker, then the record. `ssh` and `tailscaled` are not in the list.
move_hold_back_old() { # record file
	conv_holdback_write "$(mp "")" "$INSTALL/state-lock/units.list" "$INSTALL/state-lock/rewire.sh" "$MOVE_SUPERSEDED" "$MOVE_HOLDBACK_DROPIN" ||
		conv_die "the hold-back drop-ins of the old root could not be written. The old disk is unchanged apart from them; run cutover again."
	(
		umask 022
		printf 'The system moved to a new disk (move.sh cutover). This root is held back: neod, Docker and the VMs do not start from it.\nmove.sh way-back --confirm takes it back into use.\n' >"$(mp "$MOVE_SUPERSEDED")"
	) || conv_die "cannot write the marker $MOVE_SUPERSEDED."
	sync
	MOVE_KEEP_STOPPED=1
	move_record_derive "$1" "$(mp "")" source superseded "$(move_epoch_ms)"
}

cmd_cutover() {
	local rec role state from to mode vms jobs units root cut
	rec="$(mp "$MOVE_RECORD")"
	[ -f "$rec" ] || conv_die "no move has been prepared here: run prepare and copy first. Nothing was changed."
	role="$(move_record_get "$rec" role || true)"
	state="$(move_record_get "$rec" state || true)"
	[ "$role" = source ] || conv_die "cutover runs on the old disk; the record says this is the $role side."
	from="$(move_record_get "$rec" source.path)"
	to="$(move_record_get "$rec" target.path)"
	mode="$(move_record_get "$rec" mode)"
	case "$state" in
	copied) ;;
	superseded)
		move_cutover_resume "$rec"
		return 0
		;;
	*) conv_die "the record says the state is $state: cutover needs a finished copy (move.sh copy). Nothing was changed." ;;
	esac
	[ "$mode" != encrypted ] || move_need_cryptsetup
	move_release_leftovers "$mode"
	conv_say "step 1: the checks (backups younger than 24 hours are required now)"
	move_check "$from" "$to" "$mode" cutover || conv_die "the checks found problems (above). Nothing was stopped or changed."
	move_load_layout
	[ "$L_MODE" = "$mode" ] || conv_die "layout.env says $L_MODE and the record says $mode. Run prepare --redo."
	move_estimate || true
	# the packages come before the downtime too
	move_predownload_packages
	# the password and the volume are proven BEFORE anything is stopped
	conv_say "the new disk is opened once, before anything is stopped"
	move_mount_target
	move_umount_target
	vms="$(conv_running_vms)"
	jobs="$(conv_running_jobs)"
	units="$(conv_units_to_stop "$INSTALL/state-lock/units.list")"
	units="$(move_active_timers "$units")$units"
	[ -z "$jobs" ] || conv_die "these jobs are running: $(printf '%s' "$jobs" | tr '\n' ' '). Wait for them (or cancel them in neod). Nothing was stopped."
	conv_confirm "stop neod and move" "Next: the final copy to the new disk $to (serial $(move_record_get "$rec" target.serial)). neod and its services are stopped for a few minutes;
afterwards this old disk $from (serial $(move_record_get "$rec" source.serial)) is held back: it stays the way back for $MOVE_KEEP_DAYS days.
Running VMs, shut down cleanly first:  ${vms:-none}
Units stopped (last first):             ${units:-none}
The script does not reboot by itself."
	conv_say "step 2: stopping the VMs and the units"
	move_save_running "$(move_run_dir)/running.env"
	conv_shut_down_vms
	# shellcheck disable=SC2086
	conv_stop_units $units
	# a run of the timer that is under way (a one-shot notifier: nothing starts it again, its timer does)
	systemctl stop -- apt-listchanges.service >/dev/null 2>&1 || true
	# again: neod ran while the question was open and while the VMs shut down, and a job is a unit of its own that stopping neod does not stop
	jobs="$(conv_running_jobs)"
	[ -z "$jobs" ] || conv_die "these jobs started in the meantime: $(printf '%s' "$jobs" | tr '\n' ' '). The services are started again; wait for the jobs (or cancel them in neod) and run cutover again. Nothing on the old disk was changed."
	conv_say "step 3: the final copy (rsync --delete), services stopped"
	move_mount_target
	root="$(move_root_mnt)"
	move_sync_system 1
	conv_say "step 4: verifying the copy (the manifest of the stopped system, then the new disk read back after closing and opening it)"
	# The system is stopped: nothing should vanish or change under the walk. In two of five QEMU proof runs a symlink of /etc/systemd/system/timers.target.wants
	# (apt-listchanges.timer) was gone between the walk and the stat, so the manifest is walked again, up to three times, and says what it saw each time. A file
	# that really changed after the final copy shows in the comparison of the two manifests below, and the cut-over refuses.
	local tries=0
	until move_manifest_build "$(mp /)" "$(move_run_dir)/manifest.final.tsv"; do
		tries=$((tries + 1))
		conv_warn "the manifest of the stopped system could not be built (above): a file changed or vanished while it was read (try $tries of 3)"
		conv_warn "units that still run: $(systemctl list-units --type=service,timer --state=running,waiting --no-legend 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
		conv_warn "journal: $(journalctl -b --no-pager -n 40 2>/dev/null | grep -i 'listchanges\|deb-systemd\|systemctl' | tail -n 6 | cut -c1-160 | tr '\n' '|')"
		[ "$tries" -lt 3 ] ||
			conv_die "the manifest of the stopped system could not be built three times (above). Nothing on the old disk was changed; the services are started again. Run cutover again."
	done
	move_umount_target
	move_mount_target
	conv_drop_caches
	if ! move_verify_copy "$(move_run_dir)/manifest.final.tsv"; then
		conv_die "the copy differs from the stopped system (above). Nothing on the old disk was changed; the services are started again. Run cutover again."
	fi
	mkdir -p "$root/var/lib/neo-move"
	cp "$(move_run_dir)/running.env" "$root/var/lib/neo-move/running.env"
	conv_say "step 5: the boot chain of the new disk"
	if [ "$mode" = encrypted ]; then move_encrypted_prepare_root "$root"; fi
	move_boot_chain "$root"
	if [ "$mode" = encrypted ]; then move_leak_check "$root"; fi
	move_protect_disk_folders "$root"
	conv_say "step 6: the records, then the old system is held back"
	cut="$(move_epoch_ms)"
	move_record_derive "$rec" "$root" target trial "$cut"
	move_hold_back_old "$rec"
	move_umount_target
	conv_say "step 7: the firmware boot entries"
	move_efi_entries "$L_ESP_PART"
	move_cutover_done
}

# steps 7 and 8, also when the cut-over is run again after a cut between the records and the boot entries
move_cutover_resume() { # record
	local esp
	conv_say "the cut-over was done (the old system is held back). Finishing the boot entries and the recovery key."
	move_load_layout
	# not layout.env's /dev name: a restart may lie between
	esp="$(move_new_esp "$1")" || exit 1
	move_efi_entries "$esp"
	move_cutover_done
}

move_cutover_done() {
	if [ "$L_MODE" = encrypted ]; then move_show_recovery_key; fi
	conv_say "the cut-over is done. The old system is held back and stays the way back for $MOVE_KEEP_DAYS days after move.sh finish."
	conv_note "BIOS: set \"power on after AC loss\" (the box stops at the unlock page after every power cut)."
	conv_note "next: reboot (sudo reboot). The firmware tries the new disk once (BootNext); if it does not come up, the next boot is the old disk, held back."
	conv_note "on the new disk: check the apps, then move.sh finish. Way back: move.sh way-back. Until finish, a reboot returns to the old disk (BootNext was one trial boot only)."
}
