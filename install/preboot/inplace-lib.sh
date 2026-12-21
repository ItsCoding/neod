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
		if lsblk -nro FSTYPE "$IP_DISK" 2>/dev/null | grep -qx swap; then
			ip_problem "$IP_DISK has a swap partition: it would hold memory in plaintext (use a swapfile)"
		fi
	fi
	swapon --noheadings --raw --show=NAME,TYPE 2>/dev/null | awk '$2 == "partition" { found = 1 } END { exit !found }' &&
		ip_problem "a swap partition is active: it would hold memory in plaintext (use a swapfile)"
	line="$(conv_swap_problems "$(p /etc/fstab)" || true)"
	[ -z "$line" ] || ip_problem "$line"

	# 6. nothing of the preboot or the state lock is configured yet
	if [ -e "$(p "$PB_CONF")" ]; then ip_problem "$PB_CONF exists: this host is encrypted already, or an encryption was requested"; fi
	if [ -e "$(p /etc/neo/state-lock.conf)" ]; then ip_problem "/etc/neo/state-lock.conf exists: this host has the old state lock; retire it first"; fi
	step="$(ip_step)"
	case "$want:$step" in
	split:'' | split:split-refused | encrypt:split-finished | encrypt:encrypt-refused) ;;
	encrypt:'')
		[ "$IP_SPLIT_NEEDED" = 0 ] || ip_problem "/boot is still a folder of /: run  neo-preboot inplace split --root-part $part  first"
		;;
	*)
		if [ -n "$step" ]; then ip_problem "an earlier in-place run is not finished (step $step in $(ip_journal)); see docs/encrypt-in-place.md"; fi
		;;
	esac
	if [ "$want" = encrypt ] && [ -n "$step" ] && [ "$step" != split-finished ] && [ "$step" != encrypt-refused ] && [ "$IP_SPLIT_NEEDED" = 1 ]; then
		ip_problem "/boot is still a folder of /: the boot split is not finished (step $step)"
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

cmd_inplace_check() {
	local part="" want=split
	while [ $# -gt 0 ]; do
		case "$1" in
		--root-part) part="${2:-}"; shift 2 ;;
		--for) want="${2:-}"; shift 2 ;;
		*) usage ;;
		esac
	done
	[ -n "$part" ] || conv_die "name the partition that holds /: neo-preboot inplace check --root-part /dev/sda2"
	case "$want" in split | encrypt) ;; *) usage ;; esac
	conv_say "checking $part (nothing is written)"
	if ip_check "$part" "$want"; then
		ip_notes
		conv_say "no problem found"
		return 0
	fi
	printf '%s' "$IP_PROBLEMS" | while IFS= read -r line; do
		case "$line" in
		'') ;;
		[[:space:]]*) printf '%s\n' "$line" >&2 ;;
		*) printf 'problem: %s\n' "$line" >&2 ;;
		esac
	done
	ip_notes
	return 1
}

cmd_inplace() {
	local sub="${1:-}"
	[ -n "$sub" ] || usage
	shift
	case "$sub" in
	check) cmd_inplace_check "$@" ;;
	*) usage ;;
	esac
}
