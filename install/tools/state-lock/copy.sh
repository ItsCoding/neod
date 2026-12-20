#!/usr/bin/env bash
# Phase 1, the copy (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 7): the state paths of the running host to the unlocked USB volume.
# Called by prepare-usb.sh after it formatted and mounted the volume; can be run again on a prepared volume (it makes a newer snapshot).
#
#   copy.sh --staging /mnt/neo-staging [--list binds.list] [--ready-for-visit] [--login NAME]
#
#   1. checks (the lockout check, the backup repository, every target on the root file system), and that --staging is the mounted staging volume
#   2. pass 1, live:  rsync -aHAX -x --numeric-ids --sparse of every bind target
#   3. a list of the running VMs and jobs and a typed confirmation; the VMs are shut down cleanly (a VM that does not stop stops the run with
#      everything else still running), then the units of units.list are stopped, last first
#   4. pass 2, services stopped: the same rsync with --delete, then the manifest of the source (sha256 of every regular file), then the
#      manifest verified by re-reading the USB volume (page cache dropped first)
#   5. conversion.env, the manifest, the bind list and a copy of this release's install/ folder (phase 2 wires the root with exactly it)
#   6. unless --ready-for-visit: the units are started again, the VMs that were running are started
#
# Any failure after step 3 starts the services again (what was running is running). The source is never changed: rsync only reads it.
set -euo pipefail

TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
# shellcheck source-path=SCRIPTDIR
. "$TOOLS/common.sh"
INSTALL="$(cd "$TOOLS/../.." && pwd)"

STAGING=
LIST="$INSTALL/state-lock/binds.list"
READY_FOR_VISIT=0
LOGIN=
VOLATILE="/var/log /var/tmp"
STOPPED_UNITS=()
STOPPED_VMS=()
SERVICES_STOPPED=0

usage() {
	conv_die "usage: copy.sh --staging /mnt/neo-staging [--list binds.list] [--ready-for-visit] [--login NAME]"
}

units_to_stop() { # last first; every unit of units.list that is active
	local entries unit out=""
	entries="$(grep -Ev '^[[:space:]]*(#|$)' "$INSTALL/state-lock/units.list" | awk '{ a[NR] = $0 } END { for (i = NR; i > 0; i--) print a[i] }' || true)"
	while read -r unit _; do
		[ -n "$unit" ] || continue
		if systemctl is-active --quiet -- "$unit" 2>/dev/null; then out="$out$unit "; fi
	done <<<"$entries"
	printf '%s' "$out"
}

running_vms() { virsh list --name 2>/dev/null | grep -v '^[[:space:]]*$' || true; }

running_jobs() { systemctl list-units --no-legend --plain --state=active 'neo-job-*' 2>/dev/null | awk '{ print $1 }' || true; }

restart_services() {
	local unit i vm
	[ "$SERVICES_STOPPED" = 1 ] || return 0
	conv_say "starting the services again"
	for ((i = ${#STOPPED_UNITS[@]} - 1; i >= 0; i--)); do
		unit="${STOPPED_UNITS[$i]}"
		systemctl start -- "$unit" || conv_warn "$unit could not be started; start it by hand"
	done
	for vm in ${STOPPED_VMS[@]+"${STOPPED_VMS[@]}"}; do
		virsh start "$vm" >/dev/null 2>&1 || conv_warn "the VM $vm could not be started; start it in neo"
	done
	SERVICES_STOPPED=0
}

on_exit() {
	conv_exit_rc "$?"
	if [ "$CONV_RC" -ne 0 ] && [ "$SERVICES_STOPPED" = 1 ] && [ "$READY_FOR_VISIT" != 1 ]; then
		conv_warn "the copy did not finish: the services are started again"
		restart_services
	fi
	exit "$CONV_RC"
}

shut_down_vms() {
	local vm waited
	local vms
	vms="$(running_vms)"
	[ -n "$vms" ] || return 0
	while read -r vm; do
		[ -n "$vm" ] || continue
		conv_note "shutting down the VM $vm (ACPI)"
		virsh shutdown "$vm" >/dev/null 2>&1 || true
		STOPPED_VMS+=("$vm")
	done <<<"$vms"
	waited=0
	while [ -n "$(running_vms)" ]; do
		if [ "$waited" -ge "${NEO_CONV_VM_WAIT_SECONDS:-180}" ]; then
			conv_die "these VMs did not shut down in time: $(running_vms | tr '\n' ' '). Shut them down in neo (or in the guest), then run this again. Nothing else was stopped."
		fi
		sleep "${NEO_CONV_POLL_SECONDS:-5}"
		waited=$((waited + ${NEO_CONV_POLL_SECONDS:-5}))
	done
}

write_env() { # state KiB
	local kib="$1" root_src fs_uuid part_uuid disk_size login version orphan
	root_src="$(findmnt -no SOURCE / | head -n 1)"
	fs_uuid="$(findmnt -no UUID / | head -n 1)"
	part_uuid="$(conv_lsfield PARTUUID "$root_src")"
	disk_size="$(lsblk -bdno SIZE "$(conv_parent_disk "$root_src")" 2>/dev/null | head -n 1 || true)"
	version=
	if [ -f "$INSTALL/../VERSION" ]; then version="$(tr -d '\n' <"$INSTALL/../VERSION")"; fi
	# ext4's orphan_file feature: a conversion that runs e2fsck on a root without journal loses it, and puts it back from this record (review 15, N1)
	orphan=0
	if conv_has_feature "$root_src" orphan_file; then orphan=1; fi
	login="$LOGIN"
	[ -n "$login" ] || login="$(grep -E '^NEO_LOGIN_USER=' "$(conv_path /etc/neo/neo.env)" 2>/dev/null | tail -n 1 | cut -d= -f2 || true)"
	{
		echo "NEO_CONVERSION=1"
		echo "CREATED=$(date +%s)"
		echo "ROOT_FS_UUID=$fs_uuid"
		echo "ROOT_PARTUUID=$part_uuid"
		echo "ROOT_ORPHAN_FILE=$orphan"
		echo "ROOT_DISK_BYTES=${disk_size:-0}"
		echo "STATE_KIB=$kib"
		echo "TARGET_ROOT_GIB=$CONV_TARGET_ROOT_GIB"
		echo "LOGIN_USER=$login"
		echo "RELEASE_VERSION=${version:-unknown}"
		echo "TOOLS_SHA256=$(conv_tools_sha "$TOOLS")"
		echo "BIND_COUNT=$(conv_bind_entries "$LIST" | wc -l | tr -d '[:space:]')"
		echo "VOLATILE=$VOLATILE"
		echo "REPO_READY=1"
	} >"$STAGING/conversion.env.new"
	mv -f "$STAGING/conversion.env.new" "$STAGING/conversion.env"
}

main() {
	trap on_exit EXIT
	while [ $# -gt 0 ]; do
		case "$1" in
		--staging) STAGING="${2:-}"; shift 2 ;;
		--list) LIST="${2:-}"; shift 2 ;;
		--ready-for-visit) READY_FOR_VISIT=1; shift ;;
		--login) LOGIN="${2:-}"; shift 2 ;;
		*) usage ;;
		esac
	done
	[ -n "$STAGING" ] || usage
	conv_require_linux_root

	# the staging volume: the marker prepare-usb.sh wrote, a mount point, and the volume's own mapper
	[ -f "$STAGING/.neo-staging" ] || conv_die "$STAGING is not the staging volume of prepare-usb.sh (no .neo-staging marker): nothing was copied."
	mountpoint -q "$STAGING" || conv_die "$STAGING is not a mount point."
	[ "$(findmnt -no SOURCE "$STAGING" | head -n 1)" = "$(conv_path /dev/mapper/$CONV_STAGING_MAPPER)" ] ||
		conv_die "$STAGING is not on /dev/mapper/$CONV_STAGING_MAPPER."

	# a volume that carries the window marker holds the only full copy of a conversion that stopped inside its window: never written to (review 10, N1)
	! conv_window_blocks "$STAGING/$CONV_WINDOW_USB_FILE" || conv_die "$STAGING carries the window marker $CONV_WINDOW_USB_FILE (STATE=$(conv_window_state "$STAGING/$CONV_WINDOW_USB_FILE")): a conversion stopped inside its window and this volume holds the only full copy of the state. Nothing was copied. Boot the live stick and run rollback.sh (docs/encrypted-state.md)."

	# the note of an earlier `rollback.sh --from volume` (review 12, m-B): that run did not finish, and if it stopped after the partition was wiped this
	# volume holds the ONLY copy of the newer state. Only a finished rollback removes the note (review 13, m-I)
	[ ! -e "$STAGING/volume-copy.done" ] || conv_die "$STAGING holds volume-copy.done: a rollback.sh --from volume did not finish, and this volume may hold the only copy of what neo wrote since the conversion. Nothing was copied. Boot the live stick and run rollback.sh again (--from volume while the encrypted partition exists; --no-state-part --from usb when it is gone), see docs/encrypted-state.md."

	conv_say "checking the host before anything is copied or stopped"
	local problems
	if ! problems="$(conv_host_preflight "$LIST" "$TOOLS")"; then
		printf '%s\n' "$problems" >&2
		conv_die "the host is not ready for the conversion (see above). Nothing was copied or stopped."
	fi
	# the record of a finished rollback (STATE=restored) has done its job: this is the new phase 1 it asks for (review 11, m-4)
	if [ -n "$(conv_window_state "$STAGING/$CONV_WINDOW_USB_FILE")" ]; then
		conv_note "the record of a finished rollback ($CONV_WINDOW_USB_FILE: STATE=restored) is removed: this copy starts the conversion again"
		rm -f "$STAGING/$CONV_WINDOW_USB_FILE"
		sync
	fi
	# what neo's own rule says has nothing to back up, asked while Docker runs (review 11, I2); kept on the USB volume with conversion.env
	conv_exempt_list "$STAGING/$CONV_EXEMPT_FILE.new" || true
	conv_backup_warn "$(conv_path "")" "$STAGING/$CONV_EXEMPT_FILE.new"
	local kib avail_kib need
	kib="$(conv_state_kib "$LIST")"
	avail_kib="$(df -kP "$STAGING" | awk 'NR == 2 { print $4 }')"
	need=$((kib * 12 / 10))
	[ "$avail_kib" -ge "$need" ] || conv_die "the staging volume has $avail_kib KiB free; the state needs 1.2 x $kib KiB. Nothing was copied."
	conv_note "state: $kib KiB, free on the USB volume: $avail_kib KiB"

	conv_say "pass 1: copying while everything runs (the copy is a snapshot of this moment; the services are stopped for the final pass)"
	conv_sync_all "$LIST" "$(conv_path "")" "$STAGING/binds" 0

	local vms jobs units
	vms="$(running_vms)"
	jobs="$(running_jobs)"
	units="$(units_to_stop)"
	[ -z "$jobs" ] || conv_die "these jobs are running: $(printf '%s' "$jobs" | tr '\n' ' '). Wait for them (or cancel them in neo), then run this again. Nothing was stopped."
	local after="Everything is started again afterwards."
	[ "$READY_FOR_VISIT" != 1 ] || after="With --ready-for-visit the host stays stopped for the visit."
	conv_confirm "stop neo" "Next: the final pass. neo and its services are stopped for a few minutes.
Running VMs, shut down cleanly first:  ${vms:-none}
Units stopped (last first):             ${units:-none}
${after}"
	# a unit that stops after the VMs were shut down cannot take a VM with it
	shut_down_vms
	local unit
	for unit in $units; do
		STOPPED_UNITS+=("$unit")
	done
	SERVICES_STOPPED=1
	for unit in $units; do
		conv_note "stopping $unit"
		systemctl stop -- "$unit" || true
	done
	for unit in $units; do
		if systemctl is-active --quiet -- "$unit" 2>/dev/null; then
			conv_die "$unit is still running after the stop: the final pass is not consistent. The services are started again."
		fi
	done

	conv_say "pass 2: the final copy with --delete, services stopped"
	conv_sync_all "$LIST" "$(conv_path "")" "$STAGING/binds" 1

	conv_say "the manifest (sha256 of every file) of the source, then verified by reading the USB volume"
	bash "$TOOLS/manifest.sh" build --base "$(conv_path /)" --list "$LIST" --volatile "$VOLATILE" >"$STAGING/manifest.tsv.new"
	mv -f "$STAGING/manifest.tsv.new" "$STAGING/manifest.tsv"
	conv_drop_caches
	if ! bash "$TOOLS/manifest.sh" verify --base "$STAGING/binds" --list "$LIST" --manifest "$STAGING/manifest.tsv" --volatile "$VOLATILE"; then
		conv_die "the USB copy differs from the source (above). It is not a usable copy: run this again. Nothing was deleted from the host."
	fi

	write_env "$kib"
	mv -f "$STAGING/$CONV_EXEMPT_FILE.new" "$STAGING/$CONV_EXEMPT_FILE"
	cp -f "$LIST" "$STAGING/binds.list"
	rm -rf "$STAGING/neo-install.new"
	mkdir -p "$STAGING/neo-install.new"
	cp -R "$INSTALL/." "$STAGING/neo-install.new/"
	rm -rf "$STAGING/neo-install" && mv "$STAGING/neo-install.new" "$STAGING/neo-install"
	sync
	conv_say "the USB volume holds a verified copy"

	if [ "$READY_FOR_VISIT" = 1 ]; then
		SERVICES_STOPPED=0
		conv_say "the host is left stopped (--ready-for-visit). Start it again with: systemctl start $(printf '%s ' ${STOPPED_UNITS[@]+"${STOPPED_UNITS[@]}"})"
	else
		restart_services
		conv_say "services are running again. The copy is a snapshot of this moment; the visit makes a final sync from the powered-off disk."
	fi
	conv_done
}

main "$@"
