#!/usr/bin/env bash
# shellcheck disable=SC2034
# The running-system half of the in-place encryption of a single-SSD host (docs/encrypt-in-place.md). Sourced by `neo-preboot`, never run.
#
#   neo-preboot inplace check   --root-part /dev/sdXN        read-only: everything that must hold before anything is touched
#   neo-preboot inplace split   --root-part /dev/sdXN        step 1: asks the unlock environment to split /boot off the root partition
#   neo-preboot inplace encrypt --root-part /dev/sdXN        step 2: asks the unlock environment to start the encryption
#   neo-preboot inplace finish                               after the split boot (inplace-finish.service)
#   neo-preboot inplace status | pause | resume              the background pass
#
# Every destructive piece runs in the unlock environment (inplace-boot.sh) with nothing mounted from the disk, not here. This file only checks, asks
# for the typed phrase, writes the step record on the ESP (inplace-journal.sh) and builds the images that carry the steps.
# The promises of install/tools/state-lock/common.sh hold: the disk is named by the operator, every destructive step is behind a pre-flight check
# and a typed phrase that names the partition, and a password never touches argv, the environment or a file (one exception, O9: resume.key).

# shellcheck source=inplace-journal.sh
# shellcheck source-path=SCRIPTDIR
. "$PB_LIB_DIR/inplace-journal.sh"

IP_BOOT_MIB=1024
IP_SLACK_MIB=32
IP_ESP=/boot/efi
IP_MIN_RAM_MIB=1024
# the speed the duration note assumes until a measured rate replaces it (SPIKE.md S6: 46 MB/s under TCG, 55-80 MB/s on small disks)
IP_PASS_MBPS=150

ip_journal() { printf '%s/%s' "$(p "$IP_ESP")" "$PB_ESP_JOURNAL"; }
ip_step() { ij_get "$(ip_journal)" step 2>/dev/null || true; }
ip_real() { readlink -f "$1" 2>/dev/null || printf '%s' "$1"; }
ip_uuid_ok() { [[ "$1" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; }
ip_bytes() { lsblk -bdno "$1" "$2" 2>/dev/null | head -n 1 | tr -d '[:space:]' || true; }

IP_PROBLEMS=""
ip_problem() { IP_PROBLEMS="$IP_PROBLEMS$*"$'\n'; }
ip_ok() { printf '  ok: %s\n' "$*"; }

# ============================================================ check

# ip_check <root partition> <split|encrypt>: prints "ok:" lines on stdout, the problems and notes on stderr, sets IP_PROBLEMS.
# Writes nothing. Returns 0 only without a problem. Facts it sets for the callers: IP_DISK, IP_PARTUUID, IP_FSUUID, IP_ESP_PARTUUID, IP_PART_BYTES,
# IP_SPLIT_NEEDED (1/0), IP_FS_BYTES, IP_BLOCK_SIZE.
IP_DISK=""
IP_PARTUUID=""
IP_FSUUID=""
IP_ESP_PARTUUID=""
IP_PART_BYTES=0
IP_SPLIT_NEEDED=0
IP_FS_BYTES=0
IP_BLOCK_SIZE=0

ip_check() {
	local part="$1" want="$2" src fstype type disk pttype uuid fsuuid esp esp_src esp_disk bsrc step
	local pbytes bs count minblocks target reserve avail used need_mib avail_mib used_mib mem tmp rc line
	IP_PROBLEMS=""
	IP_SPLIT_NEEDED=0

	# 1. Linux, UEFI, ext4 directly on the named GPT partition
	conv_device_name_ok "$part" || {
		ip_problem "$part is not a Linux disk partition name such as /dev/sda2 or /dev/nvme0n1p2"
		return 1
	}
	[ -d "$(p /sys/firmware/efi)" ] || ip_problem "this host did not boot in UEFI mode (no /sys/firmware/efi): the in-place path is for UEFI hosts"
	src="$(findmnt -no SOURCE / 2>/dev/null | head -n 1 || true)"
	fstype="$(findmnt -no FSTYPE / 2>/dev/null | head -n 1 || true)"
	if [ -z "$src" ] || [ "$(ip_real "$src")" != "$(ip_real "$part")" ]; then
		ip_problem "/ is not on $part (it is on ${src:-nothing I can find}): name the partition that holds /"
	elif [ "$fstype" != ext4 ]; then
		ip_problem "/ on $part is ${fstype:-unknown}, not ext4"
	else
		type="$(conv_lsfield TYPE "$part")"
		disk="$(conv_parent_disk "$part")"
		if [ "$type" != part ] || [ "$disk" = "$part" ]; then
			ip_problem "$part is ${type:-unknown}, not a plain partition of a disk (LVM, RAID and device-mapper roots are not supported)"
		else
			IP_DISK="$disk"
			[ "$(conv_lsfield TYPE "$disk")" = disk ] || ip_problem "$disk is not a plain disk (RAID and device-mapper disks are not supported)"
			pttype="$(conv_lsfield PTTYPE "$disk")"
			[ "$pttype" = gpt ] || ip_problem "$disk has a ${pttype:-unknown} partition table; only GPT is supported"
			ip_ok "/ is ext4 directly on $part (GPT disk $disk)"
		fi
	fi
	uuid="$(conv_lsfield PARTUUID "$part")"
	if ip_uuid_ok "$uuid"; then IP_PARTUUID="$uuid"; else ip_problem "$part has no usable PARTUUID"; fi
	fsuuid="$(blkid -s UUID -o value "$part" 2>/dev/null | head -n 1 || true)"
	if [ -n "$fsuuid" ]; then IP_FSUUID="$fsuuid"; else ip_problem "the file system on $part has no UUID"; fi

	# 2. the ESP, mounted at /boot/efi, on the same disk
	esp="$(findmnt -no FSTYPE,SOURCE "$IP_ESP" 2>/dev/null | head -n 1 || true)"
	esp_src="${esp#* }"
	if [ -z "$esp" ] || [ "${esp%% *}" != vfat ]; then
		ip_problem "there is no ESP (vfat) mounted at $IP_ESP"
	else
		# a partition of a RAID array (/dev/md0p1) is no ESP of a disk, also with all its members on this one
		conv_device_name_ok "$esp_src" || ip_problem "the ESP $esp_src is not a plain partition of a disk"
		esp_disk="$(conv_parent_disk "$esp_src")"
		if [ -n "$IP_DISK" ] && [ "$esp_disk" != "$IP_DISK" ]; then
			ip_problem "the ESP $esp_src is not on $IP_DISK: this path is for a host with one disk"
		fi
		uuid="$(conv_lsfield PARTUUID "$esp_src")"
		if ip_uuid_ok "$uuid"; then
			IP_ESP_PARTUUID="$uuid"
			ip_ok "the ESP $esp_src is mounted at $IP_ESP"
		else
			ip_problem "the ESP $esp_src has no usable PARTUUID"
		fi
	fi

	# 3. /boot: its own partition (no split needed) or a folder of / (split needed, and room for it)
	bsrc="$(findmnt -no SOURCE /boot 2>/dev/null | head -n 1 || true)"
	pbytes="$(ip_bytes SIZE "$part")"
	IP_PART_BYTES="${pbytes:-0}"
	if [ -n "$bsrc" ] && [ "$(ip_real "$bsrc")" != "$(ip_real "$part")" ]; then
		ip_ok "/boot is its own partition ($bsrc): the split is not needed"
	else
		IP_SPLIT_NEEDED=1
		read -r avail used < <(df -B1 --output=avail,used / 2>/dev/null | tail -n 1 || true) || true
		if [[ "${avail:-}" =~ ^[0-9]+$ ]] && [[ "${used:-}" =~ ^[0-9]+$ ]]; then
			avail_mib=$((avail / 1048576))
			used_mib=$((used / 1048576))
			need_mib=$((IP_BOOT_MIB + IP_SLACK_MIB + used_mib / 10))
			if [ "$avail_mib" -lt "$need_mib" ]; then
				ip_problem "/ has $avail_mib MiB free; the split needs $need_mib MiB ($IP_BOOT_MIB MiB for /boot, $IP_SLACK_MIB MiB slack, 10 % of the $used_mib MiB in use)"
			else
				ip_ok "/boot is a folder of /; the split is needed and / has room for it ($avail_mib MiB free, $need_mib MiB needed)"
			fi
		else
			ip_problem "the free space of / could not be read (df)"
		fi
	fi

	# 4. the file system fits after the shrink
	bs="$(tune2fs -l "$part" 2>/dev/null | sed -n 's/^Block size:[[:space:]]*//p' | head -n 1 || true)"
	count="$(tune2fs -l "$part" 2>/dev/null | sed -n 's/^Block count:[[:space:]]*//p' | head -n 1 || true)"
	minblocks="$(resize2fs -P "$part" 2>&1 | sed -n 's/.*minimum size of the filesystem:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1 || true)"
	if [[ "${bs:-}" =~ ^[0-9]+$ ]] && [[ "${count:-}" =~ ^[0-9]+$ ]] && [[ "${minblocks:-}" =~ ^[0-9]+$ ]] && [[ "${pbytes:-}" =~ ^[0-9]+$ ]]; then
		IP_BLOCK_SIZE="$bs"
		IP_FS_BYTES=$((count * bs))
		reserve=$IP_SLACK_MIB
		[ "$IP_SPLIT_NEEDED" = 0 ] || reserve=$((IP_BOOT_MIB + IP_SLACK_MIB))
		target=$(((pbytes - reserve * 1048576) / bs))
		if [ "$minblocks" -gt "$target" ]; then
			ip_problem "the data on / need at least $((minblocks * bs / 1048576)) MiB and the file system may be $((target * bs / 1048576)) MiB after the $reserve MiB are taken away: free up space first"
		else
			ip_ok "the file system fits after the shrink (minimum $((minblocks * bs / 1048576)) MiB, room for $((target * bs / 1048576)) MiB)"
		fi
	else
		ip_problem "the size of the file system on $part could not be read (tune2fs, resize2fs -P, lsblk)"
	fi

	# 5. no swap partition (a swapfile is fine)
	if [ -n "$IP_DISK" ]; then
		# read in full, then searched (here and below): under pipefail `writer | grep -q` fails once grep has its match and the writer goes on
		if grep -qx swap <<<"$(lsblk -nro FSTYPE "$IP_DISK" 2>/dev/null || true)"; then
			ip_problem "$IP_DISK has a swap partition: it would hold memory in plaintext (use a swapfile)"
		fi
	fi
	swapon --noheadings --raw --show=NAME,TYPE 2>/dev/null | awk '$2 == "partition" { found = 1 } END { exit !found }' &&
		ip_problem "a swap partition is active: it would hold memory in plaintext (use a swapfile)"
	line="$(conv_swap_problems "$(p /etc/fstab)" || true)"
	[ -z "$line" ] || ip_problem "$line"

	# 6. nothing of the preboot or the state lock is configured yet
	if [ -e "$(p "$PB_CONF")" ]; then ip_problem "$PB_CONF exists: this host is encrypted already, or an encryption was requested (a request that did not run or was refused: neo-preboot inplace cancel)"; fi
	if [ -e "$(p /etc/neo/state-lock.conf)" ]; then ip_problem "/etc/neo/state-lock.conf exists: this host has the old state lock; retire it first"; fi
	step="$(ip_step)"
	case "$want:$step" in
	split:'' | split:split-refused | encrypt:'' | encrypt:split-finished | encrypt:encrypt-refused) ;;
	*) ip_problem "an earlier in-place run is not finished (step $step in $(ip_journal)); see docs/encrypt-in-place.md" ;;
	esac
	# the encryption needs the /boot of its own, whatever the record says
	if [ "$want" = encrypt ] && [ "$IP_SPLIT_NEEDED" = 1 ]; then
		if [ -z "$step" ]; then
			ip_problem "/boot is still a folder of /: run  neo-preboot inplace split --root-part $part  first"
		else
			ip_problem "/boot is still a folder of / (the boot split is not finished: step $step)"
		fi
	fi

	# 7. the unlock inputs
	if tmp="$(cmd_prepare --check 2>&1)"; then
		ip_ok "the unlock inputs are in place (ssh keys, net.env, certificate copy)"
	else
		ip_problem "the unlock environment would be incomplete: run  neo-preboot prepare  first ($(printf '%s' "$tmp" | tr '\n' ' ' | cut -c1-240))"
	fi

	# 8. backups: every stack and VM backed up within 24 hours, and the repository is off this box
	tmp="$(mktemp)"
	conv_exempt_list "$tmp" || true
	rc=0
	conv_backup_check "${ROOT:-/}" 1 "$tmp" || rc=$?
	rm -f "$tmp"
	[ -z "$CONV_BACKUP_ELSEWHERE" ] || ip_ok "not checked, these apps are on another computer (their data is not on this disk): $CONV_BACKUP_ELSEWHERE"
	case "$rc" in
	0) ip_ok "every stack and VM has a successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old" ;;
	1) ip_problem "these have no successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old:$CONV_BACKUP_MISSING
    in-place encryption rewrites every block of this disk; without a fresh backup off this box a power cut in the wrong second can cost everything" ;;
	*) ip_problem "the backups could not be checked: $CONV_BACKUP_ERROR. In-place encryption rewrites every block of this disk; without a fresh backup off this box a power cut in the wrong second can cost everything" ;;
	esac
	if tmp="$("$(p /opt/neo/node/bin/node)" "$(p /opt/neo/current/app/dist/statelock/cli-main.js)" conversion-check 2>&1)"; then
		ip_ok "the backup repository is on a network share, off this box"
	else
		ip_problem "the backup repository is not ready or not off this box ($(printf '%s' "$tmp" | tr '\n' ' ' | cut -c1-240)). In-place encryption rewrites every block of this disk; without a fresh backup off this box a power cut in the wrong second can cost everything"
	fi

	# 9. memory: argon2id and the unlock program
	mem="$(awk '$1 == "MemAvailable:" { print int($2 / 1024) }' "$(p /proc/meminfo)" 2>/dev/null || true)"
	if [[ "${mem:-}" =~ ^[0-9]+$ ]] && [ "$mem" -ge "$IP_MIN_RAM_MIB" ]; then
		ip_ok "$mem MiB of memory are free"
	else
		ip_problem "less than $IP_MIN_RAM_MIB MiB of memory are free (${mem:-unknown} MiB): argon2id and the unlock program need it"
	fi

	[ -z "$IP_PROBLEMS" ]
}

# the notes every check prints (10)
ip_notes() {
	local used_mb mins
	used_mb="$(df -B1 --output=used / 2>/dev/null | tail -n 1 | tr -d ' ' || true)"
	if [[ "${used_mb:-}" =~ ^[0-9]+$ ]]; then
		mins=$((used_mb / (IP_PASS_MBPS * 1000000) / 60 + 1))
		printf 'note: the background pass takes about used / %s MB/s: roughly %s minutes for the %s GiB in use (an estimate; a measured rate replaces it)\n' "$IP_PASS_MBPS" "$mins" "$((used_mb / 1073741824))" >&2
	else
		printf 'note: the background pass takes about used / %s MB/s\n' "$IP_PASS_MBPS" >&2
	fi
	cat >&2 <<'NOTES'
note: set the BIOS to power on after an AC loss, and keep the box on mains during the steps (a UPS is better): a host that is off cannot unlock itself.
note: a power cut during the split or the first encryption step is survived (the next boot continues or refuses, see docs/encrypt-in-place.md); a cut
      during the background pass is survived too (the next boot asks for the password, and the pass resumes). Your backups are the safety net for the rest.
NOTES
}

ip_show_problems() {
	local line
	printf '%s' "$IP_PROBLEMS" | while IFS= read -r line; do
		case "$line" in
		'') ;;
		[[:space:]]*) printf '%s\n' "$line" >&2 ;;
		*) printf 'problem: %s\n' "$line" >&2 ;;
		esac
	done
}

# <--root-part DEV> [--for split|encrypt] -> sets IP_ARG_PART and IP_ARG_FOR
ip_parse_args() {
	IP_ARG_PART=""
	IP_ARG_FOR="${1:-split}"
	shift
	while [ $# -gt 0 ]; do
		case "$1" in
		--root-part) IP_ARG_PART="${2:-}"; shift 2 ;;
		--for) IP_ARG_FOR="${2:-}"; shift 2 ;;
		*) usage ;;
		esac
	done
	[ -n "$IP_ARG_PART" ] || conv_die "name the partition that holds /: neo-preboot inplace $IP_SUB --root-part /dev/sda2"
	case "$IP_ARG_FOR" in split | encrypt) ;; *) usage ;; esac
}

cmd_inplace_check() {
	ip_parse_args split "$@"
	conv_say "checking $IP_ARG_PART (nothing is written)"
	if ip_check "$IP_ARG_PART" "$IP_ARG_FOR"; then
		ip_notes
		conv_say "no problem found"
		return 0
	fi
	ip_show_problems
	ip_notes
	return 1
}

# ============================================================ the images of a step

ip_now_ms() { printf '%s' $(($(conv_now) * 1000)); }

# The one-time code of an encryption request (docs/encrypt-in-place.md): 16 characters of a 32-letter alphabet without look-alikes (80 bits, shown in
# four groups of four), made when the owner arms the request on the running host and shown once. 80 bits make the unsalted SHA-256 that goes into the
# step record useless to anyone who reads the record (40 bits fell in about a minute on one GPU). The unlock page and the ssh menu need the code
# with the new password (the console does not: whoever sits at the keyboard is the owner). The code is never an argument of a command or in the
# environment: it moves through builtins and pipes only.
IP_CODE_ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
ip_new_code() {
	local code
	code="$(head -c 1024 /dev/urandom | LC_ALL=C tr -dc "$IP_CODE_ALPHABET" | cut -c1-16)" || return 1
	[ "${#code}" -eq 16 ] || return 1
	printf '%s' "$code"
}
# ip_sha256 TEXT: the hex digest (sha256sum on a host, shasum where there is no sha256sum)
ip_sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		printf '%s' "$1" | sha256sum | cut -d' ' -f1
	else
		printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1
	fi
}

# update-initramfs for every kernel, and proof that the image GRUB boots carries the in-place script (a build that the hook refused keeps the old
# image, which would reboot into a normal boot and leave the step waiting forever)
ip_build_images() {
	local v img list
	update-initramfs -u -k all || return 1
	v="$(default_kernel)"
	img="$(p "/boot/initrd.img-$v")"
	[ -f "$img" ] || return 1
	list="$(lsinitramfs "$img")" || return 1
	grep -qx 'neo-preboot/inplace-boot.sh' <<<"$list"
}

# a request that could not be armed: the record goes, and the images are built without the step (nothing was changed on the disk)
ip_withdraw() {
	rm -f "$(ip_journal)" "$(ip_journal).new"
	sync
	update-initramfs -u -k all || conv_warn "the images could not be rebuilt without the step; the next kernel update or 'neo-preboot refresh' does it"
}

# ============================================================ step 1: split

cmd_inplace_split() {
	local phrase journal
	IP_SUB="split"
	ip_parse_args split "$@"
	[ "$IP_ARG_FOR" = split ] || usage
	conv_say "checking $IP_ARG_PART first (nothing is written yet)"
	if ! ip_check "$IP_ARG_PART" split; then
		ip_show_problems
		conv_die "the check found problems (above). Nothing was changed."
	fi
	[ "$IP_SPLIT_NEEDED" = 1 ] || conv_die "/boot is a partition of its own already: there is nothing to split. Next:  neo-preboot inplace encrypt --root-part $IP_ARG_PART"
	phrase="$(printf '%s' "$IP_PARTUUID" | cut -c1-8) shrink"
	conv_confirm "$phrase" "Step 1 of 2: SPLIT /boot OFF the root partition $IP_ARG_PART ($IP_PARTUUID).
At the NEXT BOOT (nothing happens before it) the unlock environment shrinks the root file system by $((IP_BOOT_MIB + IP_SLACK_MIB)) MiB, shrinks the partition by $IP_BOOT_MIB MiB,
puts a new partition 'neo-boot' behind it and copies /boot there. The system starts normally afterwards; the old /boot files stay until the finish
service has made GRUB use the new partition. It takes several minutes: do not cut the power. Your backups are the safety net."
	journal="$(ip_journal)"
	mkdir -p "$(dirname "$journal")"
	ij_write "$journal" version 1 step split-requested partUuid "$IP_PARTUUID" fsUuid "$IP_FSUUID" bootMiB "$IP_BOOT_MIB" espPartUuid "$IP_ESP_PARTUUID" at "$(ip_now_ms)" ||
		conv_die "the step record could not be written on the ESP. Nothing was changed."
	if ! ip_build_images; then
		ip_withdraw
		conv_die "the initramfs images could not be built with the split step. The request is withdrawn; nothing on the disk was changed."
	fi
	conv_say "the split is armed. It runs at the next boot."
	conv_note "reboot when ready: the next boot shrinks the root file system (about 5 to 20 minutes, do not cut the power). It never reboots by itself."
	conv_note "afterwards:  neo-preboot inplace status  shows the step; then  neo-preboot inplace encrypt --root-part $IP_ARG_PART"
}

# ============================================================ finish (after the split boot)

# the status the panel shows while the split is not finished: an entry of check.json with the kernel name `boot-split`
ip_status_set() { # text
	mkdir -p "$(p "$PB_STATE")"
	check_locked merge_check_json "{\"kernel\":\"boot-split\",\"ok\":false,\"missing\":[$(json_str "boot split not finished: $1")],\"builtAt\":$(ip_now_ms)}" boot-split
	chmod 0644 "$(p "$PB_STATE/check.json")"
}
ip_status_clear() {
	[ -f "$(p "$PB_STATE/check.json")" ] || return 0
	check_locked merge_check_json "" boot-split
}

# the old /boot files of the root file system go, but only when /boot is the new partition and a view of the root under it really shows the old
# folder (no mount point, and its efi folder empty: the ESP is not visible there)
ip_cleanup_old_boot() {
	local journal bootuuid src bind
	journal="$(ip_journal)"
	[ "$(ij_get "$journal" cleaned 2>/dev/null || true)" != true ] || return 0
	bootuuid="$(ij_get "$journal" bootUuid 2>/dev/null || true)"
	src="$(findmnt -no SOURCE /boot 2>/dev/null | head -n 1 || true)"
	if [ -z "$bootuuid" ] || [ -z "$src" ] || [ "$(blkid -s UUID -o value "$src" 2>/dev/null || true)" != "$bootuuid" ]; then
		conv_warn "/boot is not the new boot partition: the old /boot files are not removed"
		return 1
	fi
	bind="$(p "$PB_RUN")/rootbind"
	mkdir -p "$bind"
	if ! mount --bind / "$bind"; then
		conv_warn "the root could not be bind-mounted: the old /boot files are not removed"
		return 1
	fi
	if mountpoint -q "$bind/boot" 2>/dev/null || [ -n "$(ls -A "$bind/boot/efi" 2>/dev/null || true)" ] || [ ! -d "$bind/boot" ]; then
		umount "$bind" || true
		conv_warn "the bind view of / does not show the old /boot folder as expected: nothing was removed"
		return 1
	fi
	find "$bind/boot" -mindepth 1 -maxdepth 1 ! -name efi -exec rm -rf -- {} + || conv_warn "some old /boot files could not be removed"
	umount "$bind" || {
		conv_warn "$bind could not be unmounted"
		return 1
	}
	rmdir "$bind" 2>/dev/null || true
	ij_set "$journal" cleaned true
	conv_say "the old /boot files of the root file system are removed"
}

# the part of the finish that needs the new /boot: GRUB on the ESP, the grub.cfg, the images; then the proof
ip_finish_split() {
	local journal bootuuid src problem="" esp_cfg cfg
	journal="$(ip_journal)"
	bootuuid="$(ij_get "$journal" bootUuid 2>/dev/null || true)"
	src="$(findmnt -no SOURCE /boot 2>/dev/null | head -n 1 || true)"
	if [ -z "$bootuuid" ] || [ -z "$src" ] || [ "$(blkid -s UUID -o value "$src" 2>/dev/null || true)" != "$bootuuid" ]; then
		problem="/boot is not the new boot partition (UUID ${bootuuid:-unknown})"
	elif ! findmnt -no TARGET "$IP_ESP" >/dev/null 2>&1; then
		problem="the ESP is not mounted at $IP_ESP"
	elif ! grub-install --target=x86_64-efi --efi-directory="$IP_ESP" --bootloader-id=debian; then
		problem="grub-install failed"
	elif ! update-grub; then
		problem="update-grub failed"
	elif ! update-initramfs -u -k all; then
		problem="update-initramfs failed"
	else
		esp_cfg="$(p "$IP_ESP/EFI/debian/grub.cfg")"
		cfg="$(p /boot/grub/grub.cfg)"
		if ! grep -qi "search.fs_uuid[[:space:]]*$bootuuid" "$esp_cfg" 2>/dev/null; then
			problem="the stub $IP_ESP/EFI/debian/grub.cfg does not search the boot partition $bootuuid"
		elif grep -Eq '^[[:space:]]*(linux|initrd)[[:space:]]+/boot/' "$cfg" 2>/dev/null; then
			problem="grub.cfg still has /boot/ in its kernel or initrd paths"
		elif ! grep -Eq '^[[:space:]]*linux[[:space:]]+/vmlinuz' "$cfg" 2>/dev/null; then
			problem="grub.cfg has no kernel entry on the boot partition"
		elif ! ls "$(p /boot)"/vmlinuz-* >/dev/null 2>&1 || ! ls "$(p /boot)"/initrd.img-* >/dev/null 2>&1; then
			problem="the new /boot has no kernel or no initramfs image"
		fi
	fi
	if [ -n "$problem" ]; then
		ip_status_set "$problem"
		conv_warn "boot split not finished: $problem. The old files stay and the step stays at split-done; this runs again at the next boot."
		return 1
	fi
	ij_set "$journal" step split-finished cleaned false
	ip_status_clear
	conv_say "the boot split is finished: GRUB boots from the new /boot partition"
	ip_cleanup_old_boot || true
}

cmd_inplace_finish() {
	local journal step
	[ $# -eq 0 ] || usage
	journal="$(ip_journal)"
	[ -f "$journal" ] || return 0
	step="$(ip_step)"
	case "$step" in
	split-done) ip_finish_split ;;
	split-finished) ip_cleanup_old_boot ;;
	encrypt-running) ip_finish_pass ;;
	*) return 0 ;;
	esac
}

# After a restart: the pass ended and the finish was cut before the step record (the password is gone from memory with the restart, so only the steps
# that need none are left). While the pass is unfinished, or while resume.key is there, the unit does it all and this does nothing.
ip_finish_pass() {
	local dev dump
	[ ! -s "$(p "$PB_RUN/resume.key")" ] || return 0
	[ -f "$(p "$PB_CONF")" ] || return 0
	dev="$(p "/dev/disk/by-partuuid/$(conf_value partUuid)")"
	dump="$(cryptsetup luksDump "$dev" 2>/dev/null || true)"
	case "$dump" in *'Version:'*) ;; *) return 0 ;; esac
	case "$dump" in *online-reencrypt*) return 0 ;; esac
	conv_say "the background pass had ended: finishing what was left"
	"$PB_LIB_DIR/reencrypt-run.sh" tail || conv_warn "the finish of the in-place encryption is not complete; see above"
}

# ============================================================ step 2: encrypt

# a request for the encryption that could not be armed: the configuration and the record go, and the images are built without them
ip_encrypt_withdraw() {
	rm -f "$(p "$PB_CONF")" "$(p "$PB_CONF").new" "$(ip_journal)" "$(ip_journal).new"
	sync
	update-initramfs -u -k all || conv_warn "the images could not be rebuilt without the step; the next kernel update or 'neo-preboot refresh' does it"
}

cmd_inplace_encrypt() {
	local ts shrink32=false journal code code_hash
	IP_SUB="encrypt"
	ip_parse_args encrypt "$@"
	[ "$IP_ARG_FOR" = encrypt ] || usage
	conv_say "checking $IP_ARG_PART first (nothing is written yet)"
	if ! ip_check "$IP_ARG_PART" encrypt; then
		ip_show_problems
		conv_die "the check found problems (above). Nothing was changed."
	fi
	# the file system must be at most 32 MiB smaller than the partition for the header: after the split it is; otherwise the unlock environment shrinks it
	if [ "$IP_FS_BYTES" -gt $((IP_PART_BYTES - IP_SLACK_MIB * 1048576)) ]; then shrink32=true; fi
	conv_confirm "encrypt this disk in place" "Step 2 of 2: ENCRYPT $IP_ARG_PART ($IP_PARTUUID) IN PLACE.
At the NEXT BOOT (nothing happens before it) the unlock environment asks for a NEW DISK PASSWORD (the unlock page of this host, ssh -t -p $PB_SSH_PORT, or the
console), then starts the encryption$([ "$shrink32" = true ] && echo ' after shrinking the file system by up to 32 MiB'). The system starts normally after that and encrypts
the rest of the disk in the background (the pass: hours for a big disk; a reboot or a power cut during it is survived). Until the pass has ended there is
no recovery key and no header backup. Your backups are the safety net: in-place encryption rewrites every block of this disk."
	ts=off
	[ ! -s "$(p "$PB_DIR/ts-unlock/tailscaled.state")" ] || ts=host
	# the one-time code (shown below, once): the record holds its hash only
	code="$(ip_new_code)" || conv_die "no one-time code could be made (/dev/urandom). Nothing was changed."
	code_hash="sha256:$(ip_sha256 "$code")"
	journal="$(ip_journal)"
	mkdir -p "$(dirname "$journal")"
	ij_write "$journal" version 1 step encrypt-requested partUuid "$IP_PARTUUID" fsUuid "$IP_FSUUID" bootMiB "$IP_BOOT_MIB" espPartUuid "$IP_ESP_PARTUUID" shrink32 "$shrink32" codeHash "$code_hash" at "$(ip_now_ms)" ||
		conv_die "the step record could not be written on the ESP. Nothing was changed."
	# plaintext on the root, and fine: it holds no secret (layout inplace)
	if ! (pb_conf_write "$(p "$PB_CONF")" "$IP_PARTUUID" inplace "$ts"); then
		rm -f "$journal" "$journal.new"
		conv_die "$PB_CONF could not be written. Nothing was changed."
	fi
	# dropbear-initramfs, its options, the lean image setting, the kernel hooks: the one helper (needs the config, so it comes after it)
	if ! (cmd_ensure_packages); then
		ip_encrypt_withdraw
		conv_die "the unlock environment's packages could not be installed. The request is withdrawn; nothing on the disk was changed."
	fi
	if ! update-initramfs -u -k all; then
		ip_encrypt_withdraw
		conv_die "the initramfs images could not be built with the unlock program. The request is withdrawn; nothing on the disk was changed."
	fi
	# the image GRUB boots must carry the step and the unlock program, and every image must pass the allow-list
	local v img list
	v="$(default_kernel)"
	img="$(p "/boot/initrd.img-$v")"
	if ! { [ -f "$img" ] && list="$(lsinitramfs "$img")" && grep -qx 'neo-preboot/inplace-boot.sh' <<<"$list" && grep -qx 'neo-preboot/preboot/main.js' <<<"$list"; } || ! cmd_check >/dev/null; then
		ip_encrypt_withdraw
		conv_die "the image of the kernel $v does not carry the unlock program or does not pass the check. The request is withdrawn; nothing on the disk was changed."
	fi
	cmd_pin || conv_warn "pin did not move the GRUB default; check  neo-preboot status"
	conv_say "the encryption is armed. It starts at the next boot."
	conv_note "reboot when ready: the next boot stops at the unlock page and waits there for the new disk password: an unattended host stays down at that prompt (docs/encrypt-in-place.md). It never reboots by itself."
	conv_note "the page is served on the address of this host, https, port 443, with the certificate of the panel's name; ssh -t -p $PB_SSH_PORT <user>@<host> and the console ask for it too."
	printf '\n'
	conv_say "ONE-TIME CODE: ${code:0:4}-${code:4:4}-${code:8:4}-${code:12:4}"
	conv_note "Write it down now: it is shown only this once and only its hash is kept. The unlock page and the ssh menu ask for it together with the new password;"
	conv_note "the console at the machine does not. A request that is older than 24 hours is not run: run this command again then (a new code is made)."
}

# a request that never ran (or was refused): the way back, only while the partition is not LUKS
cmd_inplace_cancel() {
	local step dev
	[ $# -eq 0 ] || usage
	step="$(ip_step)"
	case "$step" in encrypt-requested | encrypt-refused) ;; *) conv_die "there is no encryption request to cancel (step: ${step:-none})." ;; esac
	[ -f "$(p "$PB_CONF")" ] && [ "$(conf_value layout)" = inplace ] || conv_die "$PB_CONF is not the configuration of an in-place encryption: nothing to cancel."
	dev="$(p "/dev/disk/by-partuuid/$(conf_value partUuid)")"
	if cryptsetup isLuks -- "$dev" 2>/dev/null; then
		conv_die "$dev is encrypted already: it cannot be cancelled any more."
	fi
	rm -f "$(p "$PB_CONF")" "$(ip_journal)" "$(ip_journal).new"
	sync
	update-initramfs -u -k all || conv_warn "the images could not be rebuilt without the unlock program; 'neo-preboot refresh --now' does it"
	conv_say "the encryption request is cancelled; the disk was not touched"
}

# ============================================================ the background pass: status, pause, resume

IP_PASS_UNIT=neo-preboot-reencrypt.service

# the progress of this boot (/run), else the copy that survived the restart
ip_progress_file() {
	local f
	for f in "$(p "$PB_RUN/reencrypt.json")" "$(p "$PB_STATE/reencrypt.last.json")"; do
		if [ -f "$f" ]; then
			printf '%s' "$f"
			return 0
		fi
	done
	return 1
}

# ip_json_num <name> <text>
ip_json_num() { printf '%s' "$2" | sed -n 's/.*"'"$1"'":\([0-9][0-9]*\).*/\1/p' | head -n 1; }

cmd_inplace_status() {
	local json=0 f text state done_b total rate eta step reason pct=0
	while [ $# -gt 0 ]; do
		case "$1" in
		--json) json=1; shift ;;
		*) usage ;;
		esac
	done
	f="$(ip_progress_file || true)"
	text=""
	[ -z "$f" ] || text="$(cat "$f")"
	if [ "$json" = 1 ]; then
		printf '%s\n' "${text:-null}"
		return 0
	fi
	step="$(ip_step)"
	printf 'step: %s\n' "${step:-none}"
	# the reason of a refusal: read it here, the record itself is not for printing or pasting (it holds the hash of the one-time code)
	reason="$(ij_get "$(ip_journal)" reason 2>/dev/null || true)"
	[ -z "$reason" ] || printf 'reason: %s\n' "$reason"
	if [ -z "$text" ]; then
		printf 'pass: not started\n'
		return 0
	fi
	state="$(printf '%s' "$text" | sed -n 's/.*"state":"\([a-z]*\)".*/\1/p')"
	done_b="$(ip_json_num bytesDone "$text")"
	total="$(ip_json_num bytesTotal "$text")"
	rate="$(ip_json_num rateBps "$text")"
	eta="$(printf '%s' "$text" | sed -n 's/.*"etaSeconds":\([0-9][0-9]*\).*/\1/p')"
	if [ "${total:-0}" -gt 0 ]; then pct=$((${done_b:-0} * 100 / total)); fi
	printf 'pass: %s, %s %% (%s of %s MiB)\n' "${state:-?}" "$pct" "$((${done_b:-0} / 1048576))" "$((${total:-0} / 1048576))"
	if [ "${state:-}" = running ]; then
		printf 'speed: %s MB/s%s\n' "$((${rate:-0} / 1000000))" "$([ -n "$eta" ] && printf ', about %s minutes left' "$(((eta + 59) / 60))" || true)"
	fi
	[ "$f" = "$(p "$PB_RUN/reencrypt.json")" ] || conv_note "this is the last copy from before the restart; the unit writes a new one when it runs"
}

# pause: the unit stops, cryptsetup finishes its step and leaves the volume resumable (SPIKE S6). Nothing is lost; the pass goes on with resume.
cmd_inplace_pause() {
	[ $# -eq 0 ] || usage
	[ "$(ip_step)" = encrypt-running ] || conv_die "there is no background pass to pause (step: $(ip_step || true))."
	systemctl stop "$IP_PASS_UNIT" || conv_die "$IP_PASS_UNIT could not be stopped."
	conv_say "the pass is paused (it finished its step first); 'neo-preboot inplace resume' goes on"
}

cmd_inplace_resume() {
	[ $# -eq 0 ] || usage
	[ "$(ip_step)" = encrypt-running ] || conv_die "there is no background pass to resume (step: $(ip_step || true))."
	[ -s "$(p "$PB_RUN/resume.key")" ] || conv_die "the password is not in memory ($PB_RUN/resume.key is gone after a restart). Restart the host and unlock it: the pass goes on by itself."
	systemctl start "$IP_PASS_UNIT" || conv_die "$IP_PASS_UNIT could not be started."
	conv_say "the pass goes on; 'neo-preboot inplace status' shows it"
}

cmd_inplace() {
	local sub="${1:-}"
	[ -n "$sub" ] || usage
	shift
	IP_SUB="$sub"
	case "$sub" in
	check) cmd_inplace_check "$@" ;;
	split) cmd_inplace_split "$@" ;;
	encrypt) cmd_inplace_encrypt "$@" ;;
	cancel) cmd_inplace_cancel "$@" ;;
	finish) cmd_inplace_finish "$@" ;;
	status) cmd_inplace_status "$@" ;;
	pause) cmd_inplace_pause "$@" ;;
	resume) cmd_inplace_resume "$@" ;;
	*) usage ;;
	esac
}
