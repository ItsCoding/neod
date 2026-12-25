#!/usr/bin/env bash
# shellcheck disable=SC2034
# The system move (docs/system-disk-move.md): the record file, the identity of a disk, the layout of the new disk and the run folder. Sourced by
# move.sh, never run. The promises of install/tools/state-lock/common.sh hold for every command of the move: only a block device the operator
# names, only Linux and root, no stray NEO_CONV_*/NEO_MOVE_* variables (unless NEO_CONV_TESTING=1), typed confirmations that name the device, and a
# password only in a shell variable of the process and the stdin of cryptsetup.

MOVE_RUN_DIR=/var/lib/neo-move
MOVE_RECORD=/etc/neo/system-move.json
MOVE_SUPERSEDED=/etc/neo/system-move-superseded
MOVE_HOLDBACK_DROPIN=59-neo-system-move.conf
MOVE_ESP_MIB=1024
MOVE_BOOT_MIB=2048
MOVE_RESERVE_GIB=48
MOVE_KEEP_DAYS=7
MOVE_MNT=/mnt/neo-move
MOVE_MAPPER=neo-move-root
# root-only tmpfs: the recovery key lives here between `prepare` and the cut-over (never on a disk)
MOVE_TMP=/run/neo-move
MOVE_EFI_OLD="neod old disk"
MOVE_EFI_NEW="neod new disk"
MOVE_GPT_LINUX=0FC63DAF-8483-4772-8E79-3D69D8477DE4
MOVE_GPT_ESP=C12A7328-F81F-11D2-BA4B-00A0C93EC93B
MOVE_MIN_ROOT_MIB=16384
# what the first rsync leaves out, and what the manifest does not hash (the same list: both sides must agree)
# (tailscaled keeps running during the cut-over and rewrites its log buffers: found by the QEMU proof G3, a hash that never settles)
MOVE_VOLATILE="/var/log /var/tmp /var/lib/neo/tmp /var/lib/tailscale/tailscaled.log1.txt /var/lib/tailscale/tailscaled.log2.txt /var/lib/neo-move /etc/neo/system-move.json /etc/neo/system-move-superseded /mnt/neo-move /run/neo-move /boot"
MOVE_TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# NEO_MOVE_* variables change sizes and paths: only the tests may set them (NEO_CONV_TESTING=1). Without it a stray one stops the run.
move_refuse_overrides() {
	local name
	if [ "${NEO_CONV_TESTING:-}" = 1 ]; then
		if [ -n "${NEO_MOVE_RESERVE_GIB:-}" ]; then
			[[ "$NEO_MOVE_RESERVE_GIB" =~ ^[0-9]+$ ]] || conv_die "NEO_MOVE_RESERVE_GIB must be a number."
			MOVE_RESERVE_GIB="$NEO_MOVE_RESERVE_GIB"
		fi
		if [ -n "${NEO_MOVE_BOOT_MIB:-}" ]; then
			[[ "$NEO_MOVE_BOOT_MIB" =~ ^[0-9]+$ ]] || conv_die "NEO_MOVE_BOOT_MIB must be a number."
			MOVE_BOOT_MIB="$NEO_MOVE_BOOT_MIB"
		fi
		if [ -n "${NEO_MOVE_MIN_ROOT_MIB:-}" ]; then
			[[ "$NEO_MOVE_MIN_ROOT_MIB" =~ ^[0-9]+$ ]] || conv_die "NEO_MOVE_MIN_ROOT_MIB must be a number."
			MOVE_MIN_ROOT_MIB="$NEO_MOVE_MIN_ROOT_MIB"
		fi
		return 0
	fi
	while IFS= read -r name; do
		case "$name" in NEO_MOVE_*) conv_die "$name is set in the environment. These variables are for the tests; unset it." ;; esac
	done < <(compgen -e)
}

# Linux, root, no stray test switches. cryptsetup is needed only by the encrypted commands (move_need_cryptsetup).
move_require_linux_root() {
	local os
	os="$(uname -s)"
	[ "$os" = Linux ] || conv_die "this tool runs only on Linux (this is $os). It formats and copies disks and must never run on a Mac."
	[ "$(id -u)" = 0 ] || conv_die "run as root (sudo)."
	conv_no_stray_overrides
	move_refuse_overrides
}

move_need_cryptsetup() { conv_need_cryptsetup; }

mp() { conv_path "$1"; }

# The partition device of a disk: /dev/sda -> /dev/sda1, /dev/nvme0n1 -> /dev/nvme0n1p1
move_partdev() { # disk number
	case "$1" in *[0-9]) printf '%sp%s' "$1" "$2" ;; *) printf '%s%s' "$1" "$2" ;; esac
}

move_run_dir() { mp "$MOVE_RUN_DIR"; }

move_make_run_dir() {
	local d
	d="$(move_run_dir)"
	mkdir -p "$d"
	chmod 0700 "$d"
}

# ---- the identity of a disk: serial + PTUUID, never the /dev name alone ----
# move_disk_identity <disk>: serial|model|tableId|sizeBytes|partuuid,partuuid,...  Dies for a disk without serial.
move_disk_identity() {
	local d="$1" serial model table size parts
	serial="$(conv_lsfield SERIAL "$d")"
	[ -n "$serial" ] || conv_die "$d reports no serial: the move cannot tell it apart from another disk; stop."
	[[ "$serial" =~ ^[A-Za-z0-9\ ._:/-]+$ ]] || conv_die "the serial of $d has characters that the record cannot hold: stop."
	model="$(conv_lsfield MODEL "$d" | LC_ALL=C tr -c 'A-Za-z0-9 ._:/\n-' '_')"
	table="$(conv_lsfield PTUUID "$d")"
	[[ "$table" =~ ^[A-Za-z0-9-]*$ ]] || conv_die "the partition table id of $d has characters that the record cannot hold: stop."
	size="$(lsblk -bdno SIZE "$d" 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
	[[ "$size" =~ ^[0-9]+$ ]] || conv_die "cannot read the size of $d."
	parts="$(lsblk -nro NAME,PARTUUID "$d" 2>/dev/null | awk 'NF == 2 { print $2 }' | paste -sd, - || true)"
	[[ "$parts" =~ ^[A-Za-z0-9,-]*$ ]] || conv_die "the partition ids of $d have characters that the record cannot hold: stop."
	printf '%s|%s|%s|%s|%s' "$serial" "$model" "$table" "$size" "$parts"
}

# ---- the record (/etc/neo/system-move.json; bash writes, TypeScript reads) ----
# The format is fixed (one key per line, the identities on one line each): move_record_get reads exactly what move_record_write writes, no jq.
move_json_value() { # string with no quote or newline -> "string"
	[[ "$1" =~ ^[A-Za-z0-9\ ._:/-]*$ ]] || conv_die "the record cannot hold the value '$1'."
	printf '"%s"' "$1"
}
move_json_num() { # empty -> null, digits -> digits
	if [ -z "$1" ]; then printf null; return; fi
	[[ "$1" =~ ^[0-9]+$ ]] || conv_die "the record cannot hold the number '$1'."
	printf '%s' "$1"
}
move_json_ident() { # path|serial|model|tableId|sizeBytes|partuuids
	local path serial model table size parts rest="$1" list="" u
	path="${rest%%|*}"
	rest="${rest#*|}"
	serial="${rest%%|*}"
	rest="${rest#*|}"
	model="${rest%%|*}"
	rest="${rest#*|}"
	table="${rest%%|*}"
	rest="${rest#*|}"
	size="${rest%%|*}"
	parts="${rest#*|}"
	[ "$size" != "$parts" ] || parts=""
	if [ -n "$parts" ]; then
		local old_ifs="$IFS"
		IFS=,
		for u in $parts; do list="$list${list:+, }$(move_json_value "$u")"; done
		IFS="$old_ifs"
	fi
	printf '{ "path": %s, "serial": %s, "model": %s, "tableId": %s, "sizeBytes": %s, "partUuids": [%s] }' \
		"$(move_json_value "$path")" "$(move_json_value "$serial")" "$(move_json_value "$model")" "$(move_json_value "$table")" "$(move_json_num "$size")" "$list"
}

# The values are checked here, in the shell that runs the tool: a die inside a $(...) would only end the subshell and the record would be written
# with an empty value.
move_ident_check() { # path|serial|model|tableId|sizeBytes|partuuids
	local field n=0 rest="$1" i
	local -a fields=()
	while :; do
		fields[n]="${rest%%|*}"
		n=$((n + 1))
		[ "${rest#*|}" != "$rest" ] || break
		rest="${rest#*|}"
	done
	[ "$n" -ge 5 ] && [ "$n" -le 6 ] || conv_die "the identity '$1' has $n fields."
	for ((i = 0; i < n; i++)); do
		field="${fields[$i]}"
		if [ "$i" -eq 4 ]; then
			[[ "$field" =~ ^[0-9]+$ ]] || conv_die "the record cannot hold the number '$field'."
		else
			[[ "$field" =~ ^[A-Za-z0-9\ ._:/,-]*$ ]] || conv_die "the record cannot hold the value '$field'."
		fi
	done
}

# move_record_write <root prefix> <role> <state> <mode> <source identity> <target identity> [cutoverAt ms] [finishedAt ms] [keepUntil ms]
# Identities: path|serial|model|tableId|sizeBytes|partuuid,partuuid (the path, then move_disk_identity's output). startedAt is kept from an
# existing record. 0644, atomic (.new, sync, mv, sync), at most 4 KiB.
move_record_write() {
	local prefix="$1" role="$2" state="$3" mode="$4" src="$5" tgt="$6" cut="${7:-}" fin="${8:-}" keep="${9:-}" file started old text
	case "$role:$state" in
	source:preparing | source:copied | source:superseded | source:way-back | target:trial | target:kept | target:erased) ;;
	*) conv_die "the record cannot hold the role/state $role/$state." ;;
	esac
	case "$mode" in encrypted | plain) ;; *) conv_die "the record cannot hold the mode $mode." ;; esac
	move_ident_check "$src"
	move_ident_check "$tgt"
	for old in "$cut" "$fin" "$keep"; do
		[[ "$old" =~ ^[0-9]*$ ]] || conv_die "the record cannot hold the number '$old'."
	done
	file="$prefix$MOVE_RECORD"
	started=""
	old="$(move_record_get "$file" startedAt 2>/dev/null || true)"
	[[ "$old" =~ ^[0-9]+$ ]] && started="$old"
	[[ "${MOVE_STARTED_AT:-}" =~ ^[0-9]+$ ]] && started="$MOVE_STARTED_AT"
	[ -n "$started" ] || started=$(($(conv_now) * 1000))
	text="$(printf '{\n  "version": 1,\n  "role": %s,\n  "state": %s,\n  "mode": %s,\n  "startedAt": %s,\n  "cutoverAt": %s,\n  "finishedAt": %s,\n  "keepUntil": %s,\n  "source": %s,\n  "target": %s\n}\n' \
		"$(move_json_value "$role")" "$(move_json_value "$state")" "$(move_json_value "$mode")" "$(move_json_num "$started")" \
		"$(move_json_num "$cut")" "$(move_json_num "$fin")" "$(move_json_num "$keep")" "$(move_json_ident "$src")" "$(move_json_ident "$tgt")")"
	[ "${#text}" -le 4096 ] || conv_die "the record would be larger than 4 KiB."
	mkdir -p "$(dirname "$file")"
	(
		umask 022
		printf '%s\n' "$text" >"$file.new"
	) || conv_die "cannot write $file.new"
	chmod 0644 "$file.new"
	sync
	mv -f "$file.new" "$file"
	sync
}

# The identity string of one side of a record file (what move_record_write takes).
move_record_ident() { # file source|target
	local p k out="" part
	for k in path serial model tableId sizeBytes partUuids; do
		part="$(move_record_get "$1" "$2.$k" || true)"
		out="$out${out:+|}$part"
	done
	p="$out"
	printf '%s' "$p"
}

# move_record_derive <from file> <to root prefix> <role> <state> [cutoverAt] [finishedAt] [keepUntil]: the same two disks and mode as in <from file>,
# written to <to prefix>/etc/neo/system-move.json with another role or state (startedAt stays). Used for every change of state.
move_record_derive() {
	local from="$1" prefix="$2" role="$3" state="$4" cut="${5:-}" fin="${6:-}" keep="${7:-}" mode started
	[ -f "$from" ] || conv_die "$from does not exist."
	mode="$(move_record_get "$from" mode || true)"
	started="$(move_record_get "$from" startedAt || true)"
	MOVE_STARTED_AT="$started" move_record_write "$prefix" "$role" "$state" "$mode" "$(move_record_ident "$from" source)" "$(move_record_ident "$from" target)" "$cut" "$fin" "$keep"
}

# move_record_get <file> <key>: a flat key (state, role, mode, startedAt, ...) or source.serial / target.tableId / target.partUuids (comma list).
# null prints nothing. Prints nothing and returns 1 when the file or the key is missing.
move_record_get() {
	local file="$1" key="$2" obj="" k out
	[ -f "$file" ] || return 1
	case "$key" in
	*.*)
		obj="${key%%.*}"
		k="${key#*.}"
		;;
	*) k="$key" ;;
	esac
	out="$(awk -v obj="$obj" -v key="$k" '
		function value(s,    c, e) {
			sub(/^[ \t]+/, "", s)
			c = substr(s, 1, 1)
			if (c == "\"") { s = substr(s, 2); e = index(s, "\""); return substr(s, 1, e - 1) }
			if (c == "[") { s = substr(s, 2); e = index(s, "]"); s = substr(s, 1, e - 1); gsub(/[" \t]/, "", s); return s }
			e = match(s, /[ \t,}]/)
			if (e == 0) return s
			return substr(s, 1, e - 1)
		}
		BEGIN { found = 0 }
		{
			line = $0
			if (obj == "") {
				if (line ~ "^  \"" key "\": ") {
					v = line
					sub("^  \"" key "\": ", "", v)
					r = value(v); found = 1; print (r == "null" ? "" : r); exit
				}
			} else if (line ~ "^  \"" obj "\": \\{") {
				i = index(line, "\"" key "\": ")
				if (i > 0) {
					v = substr(line, i + length(key) + 4)
					r = value(v); found = 1; print (r == "null" ? "" : r); exit
				}
			}
		}
		END { if (!found) exit 1 }
	' "$file")" || return 1
	printf '%s' "$out"
}

# move_disk_matches <disk> <record file> <source|target>: serial and tableId both equal. A record with an empty tableId (the pre-record of a
# `prepare` that was cut before the table existed) matches on the serial alone, only when asked with the word "pre".
move_disk_matches() { # disk record which [pre]
	local ident serial table rs rt
	ident="$(move_disk_identity "$1")"
	serial="${ident%%|*}"
	table="${ident#*|}"
	table="${table#*|}"
	table="${table%%|*}"
	rs="$(move_record_get "$2" "$3.serial" || true)"
	rt="$(move_record_get "$2" "$3.tableId" || true)"
	[ -n "$rs" ] && [ "$serial" = "$rs" ] || return 1
	if [ -z "$rt" ]; then [ "${4:-}" = pre ]; return; fi
	[ "$table" = "$rt" ]
}

# ---- the layout of the new disk ----
# move_layout <disk bytes> <encrypted|plain>: "start size" in MiB for the ESP, /boot and the root; the reserve (MOVE_RESERVE_GIB) stays unallocated
# at the end. The same three partitions in both modes (O10).
move_layout() {
	local bytes="$1" mode="$2" mib boot_start root_start end root
	case "$mode" in encrypted | plain) ;; *) conv_die "the mode must be encrypted or plain." ;; esac
	[[ "$bytes" =~ ^[0-9]+$ ]] || conv_die "bad disk size '$bytes'."
	mib=$((bytes / 1048576))
	boot_start=$((1 + MOVE_ESP_MIB))
	root_start=$((boot_start + MOVE_BOOT_MIB))
	end=$((mib - MOVE_RESERVE_GIB * 1024))
	root=$((end - root_start))
	if [ "$root" -lt "$MOVE_MIN_ROOT_MIB" ]; then
		conv_die "the new disk is too small: after the ESP, /boot and a reserve of $MOVE_RESERVE_GIB GiB only $root MiB are left for the root (at least $MOVE_MIN_ROOT_MIB MiB)."
	fi
	printf '1 %s\n%s %s\n%s %s\n' "$MOVE_ESP_MIB" "$boot_start" "$MOVE_BOOT_MIB" "$root_start" "$root"
}

# move_sfdisk_script <layout lines> -> the sfdisk input (sectors of 512 bytes)
move_sfdisk_script() {
	local n=0 start size label type
	printf 'label: gpt\n'
	while read -r start size; do
		[ -n "$size" ] || continue
		n=$((n + 1))
		case "$n" in
		1) label=neo-efi type=$MOVE_GPT_ESP ;;
		2) label=neo-boot type=$MOVE_GPT_LINUX ;;
		3) label=neo-root type=$MOVE_GPT_LINUX ;;
		*) conv_die "more than three partitions in the layout." ;;
		esac
		printf 'start=%s, size=%s, type=%s, name="%s"\n' "$((start * 2048))" "$((size * 2048))" "$type" "$label"
	done <<<"$1"
}

# the kernel's start and size (512 byte sectors) of a partition
move_kernel_start() { local f; f="$(mp "/sys/class/block/$(basename "$1")/start")"; [ -r "$f" ] && tr -d '[:space:]' <"$f"; }
move_kernel_size() { local f; f="$(mp "/sys/class/block/$(basename "$1")/size")"; [ -r "$f" ] && tr -d '[:space:]' <"$f"; }

# move_find_part <disk> <start MiB> <size MiB> <partlabel>: the partition that appeared at that start (whatever its number), compared with what the
# kernel sees. Prints its device; dies on a mismatch (the caller has not made a file system yet).
move_find_part() {
	local disk="$1" start="$2" size="$3" label="$4" name type pstart psize dev found="" want_start want_size
	want_start=$((start * 2048))
	want_size=$((size * 2048))
	while read -r name type pstart psize; do
		[ "$type" = part ] || continue
		[ "$pstart" -eq "$want_start" ] || continue
		found="/dev/$name"
	done < <(lsblk -bnro NAME,TYPE,START,SIZE "$disk" 2>/dev/null || true)
	[ -n "$found" ] || conv_die "no partition at $start MiB on $disk after sfdisk (the table is not what was asked for). Nothing was formatted."
	dev="$found"
	[ "$(conv_lsfield PARTLABEL "$dev")" = "$label" ] || conv_die "$dev is not labelled $label. Nothing was formatted."
	[ "$(move_kernel_start "$dev" || true)" = "$want_start" ] && [ "$(move_kernel_size "$dev" || true)" = "$want_size" ] ||
		conv_die "the kernel sees $dev at another start or size than asked for. Nothing was formatted."
	printf '%s' "$dev"
}

# a value of layout.env (KEY=VALUE, plain values only)
move_env_get() { # file key
	[ -f "$1" ] || conv_die "$1 does not exist."
	conv_env_get "$1" "$2"
}

# The first device of the given TYPE (disk, part) in the inverse tree of a device: for an opened volume the partition under it, then the disk. `lsblk -no PKNAME`
# gives nothing for an opened volume (measured on the new host in the QEMU proof E1), the inverse tree does. Empty when there is none.
move_inverse_first() { # type device
	lsblk -nsrpo NAME,TYPE "$2" 2>/dev/null | awk -v t="$1" '$2 == t { print $1; exit }' || true
}
move_epoch_ms() { printf '%s' $(($(conv_now) * 1000)); }
