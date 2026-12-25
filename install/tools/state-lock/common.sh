#!/usr/bin/env bash
# shellcheck disable=SC2034
# Shared helpers of the state-lock conversion tools (prepare-usb.sh, copy.sh, convert.sh, rollback.sh, manifest.sh, readable-root.sh).
# Sourced, never run. docs/superpowers/specs/2026-11-26-state-encryption-design.md, 7.
#
# What every tool of this folder promises:
#   - It only ever touches a Linux block device that the operator names with an explicit argument. It never guesses a disk.
#   - It refuses to run on anything but Linux (so never on the Mac, whose disks are /dev/disk*), as anything but root, and with
#     any NEO_CONV_* variable set unless NEO_CONV_TESTING=1 (the tests' switch): a stray variable must not redirect a real run.
#   - Every destructive step is behind a typed confirmation that names the device, and behind a pre-flight check that stops first.
#   - A password only travels through a shell variable of this process and the stdin of cryptsetup: never argv, env or a file.
#
# For the tests, NEO_CONV_ROOT is put in front of the absolute paths of the mount points the tools make, and the commands
# (lsblk, cryptsetup, parted, ...) are stand-ins on the PATH (tests/unit-scripts/bin/conversion).

# The LUKS parameters of the state volume (the plan's Global Constraints): the USB volume and the new partition use the same ones.
CONV_LUKS_ARGS=(--type luks2 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000)
CONV_TARGET_ROOT_GIB=64
# The swapfile of the state volume (GiB): convert.sh makes it, and the phase 1 and phase 2 fit checks leave room for it (plus 4 GiB).
CONV_SWAP_GIB=8
CONV_STAGING_MAPPER=neo-staging
CONV_STATE_MAPPER=neo-state
# One rule for every password the owner sets (convert.sh, prepare-usb.sh and `neo-unlock passwd`): 12 to 512 characters.
CONV_MIN_PASSWORD=12
CONV_MAX_PASSWORD=512
# ... and at most this many bytes of JSON-escaped UTF-8 (the lock page's body limit and the socket's request limit are 1 KiB for the whole request; the
# same number as NEW_SECRET_MAX_BYTES in apps/server/src/statelock/cli.ts; final review M3), in Unicode normal form C like `neo-unlock passwd` takes it.
CONV_MAX_PASSWORD_BYTES=900

# ---- the end of a run (review 11, I3) ----
# bash 3.2 (a Mac) runs the EXIT trap with $? = 0 after `set -u` stopped a script on an unset variable: a death in the middle would look like
# success. Every tool installs an EXIT trap that goes through conv_exit_rc, and sets CONV_DONE=1 (conv_done) only where it really ends well; an
# exit 0 without it becomes 70.
CONV_DONE=0
CONV_RC=0
conv_done() { CONV_DONE=1; }
conv_exit_rc() { # rc -> CONV_RC
	CONV_RC="$1"
	conv_echo_on
	if [ "$CONV_RC" -eq 0 ] && [ "${CONV_DONE:-0}" != 1 ]; then
		printf 'error: %s stopped unexpectedly (an error in the script itself, such as an unset variable; see above). It did NOT finish: do not go on as if it had.\n' "$(basename "$0")" >&2
		CONV_RC=70
	fi
}
# the EXIT trap of a tool that has nothing else to clean up
conv_exit_guard() {
	conv_exit_rc "$?"
	exit "$CONV_RC"
}

# ---- typed passwords ----
# The terminal's echo is off from before the first password prompt until after the last. `read -s` alone turns it off only once the read has started,
# after the prompt is out, and on again between two prompts: what is typed then would be on the screen.
CONV_TTY=""
conv_is_tty() { [ -t 0 ]; }
conv_echo_off() {
	if ! conv_is_tty || [ -n "$CONV_TTY" ]; then return 0; fi
	CONV_TTY="$(stty -g)"
	# a signal would end the script with the echo still off
	trap 'conv_echo_on; kill -INT "$$"' INT
	trap 'conv_echo_on; kill -TERM "$$"' TERM
	trap 'conv_echo_on; kill -HUP "$$"' HUP
	stty -echo
}
conv_echo_on() { # safe to call at any time: every end of a tool calls it
	[ -n "$CONV_TTY" ] || return 0
	stty "$CONV_TTY" || true
	CONV_TTY=""
	trap - INT TERM HUP
}

conv_say() { printf '==> %s\n' "$*"; }
conv_note() { printf '    %s\n' "$*"; }
conv_warn() { printf 'warning: %s\n' "$*" >&2; }
conv_die() {
	printf 'refusing: %s\n' "$*" >&2
	conv_echo_on
	exit 1
}

# The ext4 journal (review 14, I1): step 4 of convert.sh removes it for the scrub of the shrunk root (an old copy of a block can stay in a journal)
# and puts it back; rollback.sh puts it back after a stop in between. The file system must not be mounted.
conv_has_journal() { # no pipe into grep -q: under pipefail its early end reads as "no journal"
	local facts
	facts="$(tune2fs -l "$1" 2>/dev/null)" || return 1
	grep -q '^Filesystem features:.*has_journal' <<<"$facts"
}
conv_ensure_journal() { # device
	conv_has_journal "$1" && return 0
	tune2fs -O has_journal "$1" >/dev/null || return 1
	conv_has_journal "$1"
}

# ext4's orphan_file feature (Debian 13's mke2fs turns it on; review 15, N1). e2fsck on a root WITHOUT a journal (the scrub of step 4, or a rollback after a
# stop in it) clears it, and the root would go on with the classic orphan list: it works, but it is not the file system Debian made. Phase 1 records the
# feature (conversion.env: ROOT_ORPHAN_FILE=1); once the journal is back, the feature goes back too. The file system must not be mounted.
conv_has_feature() { # device feature
	tune2fs -l "$1" 2>/dev/null | grep -E '^Filesystem features:' | grep -Eq "(^|[[:space:]])$2([[:space:]]|\$)"
}
conv_restore_orphan_file() { # device conversion.env
	[ "$(conv_env_get "$2" ROOT_ORPHAN_FILE)" = 1 ] || return 0
	conv_has_feature "$1" orphan_file && return 0
	tune2fs -O orphan_file "$1" >/dev/null || return 1
	conv_has_feature "$1" orphan_file
}

# The clock: seconds since the epoch. NEO_CONV_NOW (tests only, with NEO_CONV_TESTING=1) pins it. conv_utc <seconds>: the same time as a text in UTC
# (GNU date, then the BSD form the tests may run with).
conv_now() { printf '%s' "${NEO_CONV_NOW:-$(date +%s)}"; }
conv_utc() { date -u -d "@$1" '+%Y-%m-%d %H:%M:%S UTC' 2>/dev/null || date -u -r "$1" '+%Y-%m-%d %H:%M:%S UTC'; }

# $NEO_CONV_ROOT (tests only) in front of an absolute path.
conv_path() { printf '%s%s' "${NEO_CONV_ROOT:-}" "$1"; }

# Only Linux, only root, and no stray test switches.
conv_require_linux_root() {
	local os
	os="$(uname -s)"
	[ "$os" = Linux ] || conv_die "this tool runs only on Linux (this is $os). It formats and resizes disks and must never run on a Mac."
	[ "$(id -u)" = 0 ] || conv_die "run as root (sudo)."
	conv_need_cryptsetup
	conv_no_stray_overrides
}

# Final review M2: every tool of the conversion reads, opens or formats a LUKS volume. A host without cryptsetup (the NUC's root: nothing installs
# it, and the lock page's opener needs it at every boot) would answer `cryptsetup isLuks` with exit 127, which `! cryptsetup isLuks` reads as
# "not a LUKS disk".
conv_need_cryptsetup() {
	command -v cryptsetup >/dev/null 2>&1 ||
		conv_die "cryptsetup is not installed on this system. Install it (apt install cryptsetup-bin) and run this again. Nothing was changed."
}

# conv_is_luks <device>: true for a LUKS volume (exit 0), false for anything else that cryptsetup answers (exit 1). Every other exit is no answer and stops
# the tool: 126/127 (cannot run), 2 (permission), 3 (memory), 4 (no such device), 5 (busy). It must never count as "not a LUKS disk".
conv_is_luks() {
	local rc=0
	cryptsetup isLuks -- "$1" || rc=$?
	case "$rc" in
	0) return 0 ;;
	1) return 1 ;;
	126 | 127) conv_die "cryptsetup cannot be run on this system (exit $rc), so $1 cannot be checked. Install it (apt install cryptsetup-bin). Nothing was changed." ;;
	*) conv_die "cryptsetup isLuks gave no answer for $1 (exit $rc: not 'is' and not 'is not' a LUKS volume; the device may be busy or gone for a moment). Nothing was changed. Try again." ;;
	esac
}

conv_no_stray_overrides() {
	local name
	if [ "${NEO_CONV_TESTING:-}" = 1 ]; then return 0; fi
	while IFS= read -r name; do
		case "$name" in NEO_CONV_*) conv_die "$name is set in the environment. These variables are for the tests; unset it." ;; esac
	done < <(compgen -e)
}

# lsblk field of one device (empty when it has none). `lsblk -dno FIELD <dev>`.
conv_lsfield() { lsblk -dno "$1" "$2" 2>/dev/null | head -n 1 | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' || true; }

# A device name that the tools accept: a whole disk or a partition of the usual Linux kinds. Never /dev/disk*, never a path in
# another folder, never a link (resolved by the caller with conv_block_device).
conv_device_name_ok() {
	[[ "$1" =~ ^/dev/(sd[a-z]+[0-9]*|vd[a-z]+[0-9]*|xvd[a-z]+[0-9]*|nvme[0-9]+n[0-9]+(p[0-9]+)?|mmcblk[0-9]+(p[0-9]+)?)$ ]] && return 0
	# loop devices are no disk of a host: only the tests' switch (the dev target's loop disks) lets them through
	[ "${NEO_CONV_TESTING:-}" = 1 ] && [[ "$1" =~ ^/dev/loop[0-9]+(p[0-9]+)?$ ]]
}

# conv_block_device <dev> <what>: dies unless it is the name of a Linux block device (type disk or part per lsblk).
conv_block_device() {
	local dev="$1" what="$2" type
	case "$dev" in /dev/disk* | /dev/rdisk*) conv_die "$what $dev is a macOS disk node." ;; esac
	conv_device_name_ok "$dev" || conv_die "$what must be a Linux block device such as /dev/sdb or /dev/nvme0n1p3, got: $dev"
	type="$(conv_lsfield TYPE "$dev")"
	case "$type" in disk | part) ;; *) conv_die "$what $dev is not a block device (lsblk says: ${type:-nothing})." ;; esac
}

# The whole disk of a device: itself for a disk, the disk under a partition or under an opened volume. Read from the inverse tree (-s: the device, then
# what it sits on). Never `lsblk -no PKNAME`: that lists what sits ON the device as well, sorted by device number, so the opened volume (254:x) came before
# its NVMe partition (259:x) and the "disk" of the partition was the partition itself (QEMU proof G5: the leak check read the wrong area).
# A device with no disk under it, or with more than one (RAID), is given back as it is.
conv_parent_disk() {
	local dev="$1" up
	up="$(lsblk -nsrpo NAME,TYPE "$dev" 2>/dev/null | awk '($2 == "disk" || $2 == "loop") && !seen[$1]++ { n++; d = $1 } END { if (n == 1) print d }' || true)"
	printf '%s' "${up:-$dev}"
}

# True when the device or any partition of it is mounted somewhere.
conv_device_mounted() {
	local mp
	mp="$(lsblk -nro MOUNTPOINT "$1" 2>/dev/null | tr -d '[:space:]' || true)"
	[ -n "$mp" ]
}

# True when the disk holds no partition and no filesystem or LUKS signature (by lsblk).
conv_device_empty() {
	local dev="$1" fs lines
	fs="$(conv_lsfield FSTYPE "$dev")"
	lines="$(lsblk -nro NAME "$dev" 2>/dev/null | wc -l | tr -d '[:space:]')"
	[ -z "$fs" ] && [ "${lines:-0}" -le 1 ]
}

# ---- the operator ----
# Everything the operator types is read from standard input line by line (a terminal, or a pipe in the tests).
conv_read_line() { # prompt -> $REPLY
	local prompt="$1"
	printf '%s' "$prompt" >&2
	IFS= read -r REPLY || conv_die "no input (the standard input ended)."
}

# conv_confirm <phrase> <what happens>: prints what will happen and needs the exact phrase.
conv_confirm() {
	local phrase="$1"
	shift
	printf '\n%s\n' "$*" >&2
	conv_read_line "Type exactly  $phrase  to go on, anything else stops here: "
	[ "$REPLY" = "$phrase" ] || conv_die "the confirmation did not match; nothing was changed by this step."
}

# conv_pause <what comes next>: the guided phase 2 waits for Enter before every step.
conv_pause() {
	printf '\n==> %s\n' "$*" >&2
	conv_read_line "Press Enter to run this step (Ctrl-C stops): "
}

# The length of a password the way the lock page and `neo-unlock passwd` count it: UTF-16 units (a character outside the BMP, such as an emoji, is two).
# Characters by wc -m in a UTF-8 locale, plus one for every four-byte sequence (its first byte is 0xF0 to 0xF4).
conv_secret_units() {
	local chars astral
	chars="$(printf '%s' "$1" | LC_ALL=C.UTF-8 wc -m | tr -d '[:space:]')"
	astral="$(printf '%s' "$1" | LC_ALL=C tr -cd '\360-\364' | wc -c | tr -d '[:space:]')"
	printf '%s' $((chars + astral))
}

# The bytes of a password the way the lock page and `neo-unlock` send it: UTF-8, with the JSON escapes (a quote and a backslash take two bytes; \b \t \n
# \f \r two; every other control character below 0x20 six, \u00XX).
conv_secret_json_bytes() {
	local bytes quote ctl ctl_short
	bytes="$(printf '%s' "$1" | LC_ALL=C wc -c | tr -d '[:space:]')"
	quote="$(printf '%s' "$1" | LC_ALL=C tr -cd '"\\' | wc -c | tr -d '[:space:]')"
	ctl="$(printf '%s' "$1" | LC_ALL=C tr -cd '\001-\037' | wc -c | tr -d '[:space:]')"
	ctl_short="$(printf '%s' "$1" | LC_ALL=C tr -cd '\010\011\012\014\015' | wc -c | tr -d '[:space:]')"
	printf '%s' $((bytes + quote + ctl_short + 5 * (ctl - ctl_short)))
}

# Whether a password is in Unicode normal form C, which `neo-unlock passwd` insists on (no path normalises what is typed: a password set in another form
# only opens from the device that typed it). Plain ASCII always is. Anything else is checked with perl's Unicode::Normalize (the stick's package list has
# perl; the NUC has it from the standard task). Returns 0 yes, 1 no, 2 not valid UTF-8, 3 cannot be checked (no perl, or no Unicode::Normalize).
conv_secret_is_nfc() {
	local rc=0
	[ -n "$(printf '%s' "$1" | LC_ALL=C tr -cd '\200-\377')" ] || return 0
	printf '%s' "$1" | perl -MEncode -MUnicode::Normalize -e 'local $/; my $b = <STDIN>; my $s = eval { Encode::decode("UTF-8", $b, Encode::FB_CROAK) }; exit 10 unless defined $s; exit(NFC($s) eq $s ? 0 : 1)' 2>/dev/null || rc=$?
	case "$rc" in 0 | 1) return "$rc" ;; 10) return 2 ;; *) return 3 ;; esac
}

# A password, asked twice (a terminal reads it without echo). Sets CONV_PASSWORD. Never exported, never in argv.
conv_ask_new_password() {
	local a b units jbytes nfc=0
	conv_echo_off
	conv_read_secret "New password for the encrypted state ($CONV_MIN_PASSWORD to $CONV_MAX_PASSWORD characters): " a
	units="$(conv_secret_units "$a")"
	[ "$units" -ge "$CONV_MIN_PASSWORD" ] || conv_die "the password is shorter than $CONV_MIN_PASSWORD characters."
	[ "$units" -le "$CONV_MAX_PASSWORD" ] || conv_die "the password is longer than $CONV_MAX_PASSWORD characters."
	jbytes="$(conv_secret_json_bytes "$a")"
	[ "$jbytes" -le "$CONV_MAX_PASSWORD_BYTES" ] ||
		conv_die "the password takes $jbytes bytes as the lock page sends it (UTF-8; a quote or a backslash counts twice), and the page and the socket carry at most $CONV_MAX_PASSWORD_BYTES bytes of password. Use a shorter one, or fewer non-ASCII characters."
	conv_secret_is_nfc "$a" || nfc=$?
	case "$nfc" in
	0) ;;
	1) conv_die "the password is not in Unicode normal form C (an accented letter typed as a base letter plus a mark). Type the letters as single characters, or use another password." ;;
	2) conv_die "the password is not valid UTF-8. Check the keyboard layout (loadkeys) and type it again." ;;
	*) conv_die "this system has no perl with Unicode::Normalize to prove that the password is in Unicode normal form C. Use a password of plain ASCII characters (it opens from every device), or install perl." ;;
	esac
	conv_read_secret "Again: " b
	conv_echo_on
	[ "$a" = "$b" ] || conv_die "the two entries differ."
	CONV_PASSWORD="$a"
}

conv_ask_password() { # prompt
	conv_echo_off
	conv_read_secret "${1:-Password: }" CONV_PASSWORD
	conv_echo_on
	[ -n "$CONV_PASSWORD" ] || conv_die "no password."
}

conv_read_secret() { # prompt varname
	local prompt="$1" __var="$2" __val
	printf '%s' "$prompt" >&2
	if conv_is_tty; then
		IFS= read -rs __val || conv_die "no input."
		printf '\n' >&2
	else
		IFS= read -r __val || conv_die "no input (the standard input ended)."
	fi
	printf -v "$__var" '%s' "$__val"
}

# ---- cryptsetup, with the password on stdin and no trailing newline (the same bytes as the lock page and neo-unlock send) ----
conv_luks_format() { # device (password in CONV_PASSWORD)
	printf '%s' "$CONV_PASSWORD" | cryptsetup luksFormat "${CONV_LUKS_ARGS[@]}" --batch-mode --key-file=- -- "$1"
}
conv_luks_open() { # device mapper [extra args]
	local dev="$1" name="$2"
	shift 2
	printf '%s' "$CONV_PASSWORD" | cryptsetup open --key-file=- "$@" -- "$dev" "$name"
}

# ---- the recovery key ----
# In the form neo shows it (recovery.ts: key + 3 bytes of sha256("neo-recovery-key" || key), base32, 8 groups of 7). Used by convert.sh (the
# state volume), the system move and the in-place encryption.
conv_recovery_key_hex() { od -An -tx1 -N32 /dev/urandom | tr -d ' \n'; }
conv_hex_bytes() { # hex -> bytes on stdout
	local hex="$1" i
	for ((i = 0; i < ${#hex}; i += 2)); do printf '%b' "\\x${hex:i:2}"; done
}
conv_recovery_passphrase() { # hex of the 32 bytes -> the 56 characters
	local hex="$1" check
	check="$({ printf 'neo-recovery-key'; conv_hex_bytes "$hex"; } | openssl dgst -sha256 -binary | od -An -tx1 -N3 | tr -d ' \n')"
	printf '%s%s' "$hex" "$check" | awk '
		BEGIN { a = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; h = "0123456789abcdef" }
		{
			n = length($0); bits = ""
			for (i = 1; i <= n; i++) {
				v = index(h, substr($0, i, 1)) - 1
				bits = bits (v >= 8 ? "1" : "0") ((v % 8) >= 4 ? "1" : "0") ((v % 4) >= 2 ? "1" : "0") ((v % 2) >= 1 ? "1" : "0")
			}
			out = ""
			for (i = 1; i + 4 <= length(bits); i += 5) {
				c = 0
				for (j = 0; j < 5; j++) c = c * 2 + (substr(bits, i + j, 1) == "1" ? 1 : 0)
				out = out substr(a, c + 1, 1)
			}
			printf "%s", out
		}'
}
conv_recovery_dashed() { # 56 characters -> 8 groups of 7
	printf '%s' "$1" | awk '{ for (i = 1; i <= length($0); i += 7) printf "%s%s", (i > 1 ? "-" : ""), substr($0, i, 7) }'
}

# conv_add_recovery_key <partition> <passphrase of 56 characters>: keyslot 1. The password (CONV_PASSWORD) goes to cryptsetup on stdin, the new
# passphrase through a descriptor (/dev/fd/N): neither is ever in argv. Then the passphrase is proven by --test-passphrase. Returns 1 on a failure
# (CONV_RECOVERY_ERROR names which: added|test).
CONV_RECOVERY_ERROR=""
conv_add_recovery_key() {
	CONV_RECOVERY_ERROR=""
	printf '%s' "$CONV_PASSWORD" | cryptsetup luksAddKey --key-file=- --key-slot 1 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000 -- "$1" <(printf '%s' "$2") || {
		CONV_RECOVERY_ERROR=added
		return 1
	}
	printf '%s' "$2" | cryptsetup open --test-passphrase --key-file=- -- "$1" || {
		CONV_RECOVERY_ERROR="test"
		return 1
	}
}

# ---- numbers ----
conv_gib_bytes() { printf '%s' $(($1 * 1024 * 1024 * 1024)); }

# `<octal mode> <user>:<group>` helpers are in install/lib.sh; here only a portable sha256.
conv_sha256_cmd() {
	if command -v sha256sum >/dev/null 2>&1; then printf 'sha256sum'; else printf 'shasum -a 256'; fi
}

# The bind list as "kind target" lines (comments and blanks dropped); dies when it is empty.
conv_bind_entries() { # list file
	local out
	[ -r "$1" ] || conv_die "the bind list $1 is missing"
	out="$(grep -Ev '^[[:space:]]*(#|$)' "$1" || true)"
	[ -n "$out" ] || conv_die "the bind list $1 has no entries"
	printf '%s\n' "$out"
}

# Reads one KEY from a conversion.env without sourcing it: only the form KEY=VALUE with a plain value is accepted.
conv_env_get() { # file key
	local line
	line="$(grep -E "^$2=" "$1" | tail -n 1 || true)"
	line="${line#*=}"
	[[ "$line" =~ ^[A-Za-z0-9._:/@+,\ -]*$ ]] || conv_die "$1: the value of $2 has characters that are not allowed"
	printf '%s' "$line"
}

# The hash of the scripts the live stick carries (live-image.sh puts it in BUILT; phase 1 records the one of the scripts it ran from in
# conversion.env). convert.sh refuses when the two differ: wire-root.sh must be the one that matches the release's install/ folder (review 9, m9).
CONV_STICK_SCRIPTS=(common.sh convert.sh rollback.sh wire-root.sh manifest.sh)
conv_tools_sha() { # folder of the scripts
	local f
	local sha
	sha="$(conv_sha256_cmd)"
	for f in "${CONV_STICK_SCRIPTS[@]}"; do cat "$1/$f"; done | $sha | awk '{ print $1 }'
}

# ---- the window marker (review 10, N1) ----
# While the state is gone from the root and the new volume is not finished, the USB volume holds the only full copy. That fact is written to disk, on
# BOTH sides, before the first deletion: a stop (power cut, Ctrl-C, a failing command) inside the window is then known to every later run, whatever
# the order of binds.list or the content of the half-emptied root:
#   <staging>/window.open        on the USB volume
#   /etc/neo/conversion-window   on the root (a path that is not a bind target, so step 3 does not delete it and the final sync does not copy it)
# STATE=window until step 5 has made the volume whole (verified, recovery key, swapfile, NAS units, header backup), then STATE=ready until step 6 has
# wired the root. With STATE=window or ready on either side nothing writes to the USB volume (convert.sh, copy.sh, prepare-usb.sh in every mode) and
# only rollback.sh, which restores the root from the USB volume, goes on; wire-root.sh by hand refuses STATE=window.
#
# The order of the writes is what makes every leftover of a power cut safe to read (review 11, C1, m-4):
#   step 3      USB window, root window                 (a stop between them: the root is still whole)
#   step 5      USB ready, root ready                   (so root=ready always means the volume is whole and the USB says so too)
#   step 6      USB removed, root removed LAST          (wire-root.sh; a root marker left over keeps neo held back, see below)
#   rollback    USB restored, root removed, USB removed (a USB marker left over says STATE=restored: the root holds its state again)
# STATE=restored is the record of a finished rollback: no tool restores again because of it, and phase 1 removes it.
#
# The hold-back (review 11, m-6): while the root carries its marker, every unit of units.list has a drop-in with
# ConditionPathExists=!/etc/neo/conversion-window. A NUC that boots from its half-emptied disk starts none of neo, Docker or libvirt, whatever the
# order of binds.list: nothing can back up emptied volumes, and nothing writes newer state that a later rollback would overwrite.
CONV_WINDOW_ROOT_FILE=/etc/neo/conversion-window
CONV_WINDOW_USB_FILE=window.open
CONV_HOLDBACK_DROPIN=48-neo-conversion-window.conf

conv_manifest_sha() { # file -> sha256 hex
	local sha
	sha="$(conv_sha256_cmd)"
	$sha <"$1" | awk '{ print $1 }'
}

# conv_window_write <file> <state: window|ready> <root fs uuid> <sha256 of manifest.final.tsv> <opened: epoch seconds>
conv_window_write() {
	mkdir -p "$(dirname "$1")"
	{
		echo "NEO_CONVERSION_WINDOW=1"
		echo "STATE=$2"
		echo "ROOT_FS_UUID=$3"
		echo "MANIFEST_SHA256=$4"
		echo "OPENED=$5"
	} >"$1.new"
	mv -f "$1.new" "$1"
	sync
}

# The state in a marker file: empty when there is none; window, ready or restored as written. The file's existence makes it a marker: a truncated or
# unreadable file, or an unknown word, counts as window (review 11, m-2).
conv_window_state() { # file
	local s=""
	[ -e "$1" ] || [ -L "$1" ] || return 0
	s="$(grep -E '^STATE=' "$1" 2>/dev/null | tail -n 1 | cut -d= -f2-)" || s=""
	case "$s" in window | ready | restored) printf '%s' "$s" ;; *) printf window ;; esac
}

# True when the marker forbids writing to the USB volume: window or ready (restored is only the record of a finished rollback).
conv_window_blocks() { # file
	local s
	s="$(conv_window_state "$1")"
	[ -n "$s" ] && [ "$s" != restored ]
}

# One value of a marker file, or nothing when it cannot be read (a marker is never a reason to die while it is read).
conv_marker_get() { # file key
	local v=""
	v="$(grep -E "^$2=" "$1" 2>/dev/null | tail -n 1 | cut -d= -f2-)" || v=""
	[[ "$v" =~ ^[A-Za-z0-9._:/@+,-]*$ ]] || v=""
	printf '%s' "$v"
}

# The hold-back drop-ins on a root (mounted read-write), synced: one for every unit of units.list that has a unit file on that root. A unit that
# is not installed cannot start and gets none: a <unit>.d folder alone would make `systemctl cat` report it as installed, and the wiring of
# step 6 would then fail on it (review 12, I-A). "Installed" is rewire.sh's own question (neo_unit_installed, `systemctl --root
# list-unit-files`), so the hold-back and the wiring agree. Sets CONV_HELD to the number of units held back; returns 1 when a drop-in could not
# be written.
CONV_HELD=0
#
# The system move (install/tools/system-move/move.sh) holds back the OLD root the same way, with its own marker and its own drop-in name: the optional
# 4th and 5th argument. The defaults are the conversion's, so its callers are unchanged. The drop-in names the marker it waits for.
conv_holdback_write() { # root units.list rewire.sh [marker path (default: the conversion window marker)] [drop-in name]
	local root="$1" unit _flag dir marker="${4:-$CONV_WINDOW_ROOT_FILE}" name="${5:-$CONV_HOLDBACK_DROPIN}" writer
	CONV_HELD=0
	[[ "$name" =~ ^[A-Za-z0-9._-]+\.conf$ ]] || return 1
	case "$marker" in /?*) ;; *) return 1 ;; esac
	writer="the conversion (install/tools/state-lock/convert.sh)"
	[ "$marker" = "$CONV_WINDOW_ROOT_FILE" ] || writer="the system move (install/tools/system-move/move.sh)"
	# shellcheck source=/dev/null
	. "$3" || return 1
	while read -r unit _flag; do
		case "$unit" in '' | '#'*) continue ;; esac
		neo_unit_installed "$unit" "$root" || continue
		dir="$root/etc/systemd/system/$unit.d"
		mkdir -p "$dir" || return 1
		printf '[Unit]\n# Written by %s with %s: nothing that uses the state starts while that\n# file is there (a stop inside the conversion). Removed with it.\nConditionPathExists=!%s\n' "$writer" "$marker" "$marker" >"$dir/$name" || return 1
		CONV_HELD=$((CONV_HELD + 1))
	done <"$2"
	sync
}

conv_holdback_remove() { # root [drop-in name]
	local dir name="${2:-$CONV_HOLDBACK_DROPIN}"
	for dir in "$1"/etc/systemd/system/*.d; do
		[ -e "$dir/$name" ] || continue
		rm -f "$dir/$name"
		rmdir "$dir" 2>/dev/null || true
	done
}

# The root's marker goes, then its hold-back: the units may start from the next boot on.
conv_window_close_root() { # root (mounted read-write)
	rm -f "$1$CONV_WINDOW_ROOT_FILE"
	sync
	conv_holdback_remove "$1"
	sync
}

# ---- the backup records (review 9, C1; review 10, m-B, m-C) ----
# While the state is off the root the USB volume is the only full on-site copy: every stack and VM needs a successful off-host backup less than
# CONV_BACKUP_MAX_AGE_HOURS old in neo's own records (the database: stack, docker_backup_run, vm_backup; the VMs from /etc/libvirt/qemu). A stack
# with nothing to back up (neo refuses to start a backup of it, so it can never have a record) is not counted, and named, so that the visit's typed
# confirmation lists it.
#
# "Nothing to back up" is neo's own rule, not a reading of the stored settings (review 11, I2): neo backs up every volume of the stack that the
# settings do not name, and uses all defaults for settings it cannot parse. Only neo can apply that rule (it needs the live Docker volumes), so
# phase 1 asks it on the running host (`neo-unlock conversion-exempt`, apps/server/src/statelock/conversion-exempt.ts, with the rule of
# apps/server/src/backups/docker/eligibility.ts that the backup service itself uses) and keeps the answer on the USB volume as backup-exempt.list:
#   stack <name>     a stack with nothing to back up
#   volume <name>    every Docker volume of the host at that moment
# A stack is exempt only when that list names it, its stored settings STILL switch off the project folder and every volume, database dump and bind
# folder (they may have changed since), and no volume folder exists below var/lib/docker/volumes that the list does not name (a volume made after
# phase 1 could be the stack's). Without the list nothing is exempt. The query walks each list with json_tree, which also takes a stored value that
# is not a list: any "enabled": true in it counts, and nothing in it breaks the query.
CONV_BACKUP_MAX_AGE_HOURS=24
CONV_EXEMPT_FILE=backup-exempt.list

# conv_exempt_list <out file>: neo's answer, as the lines above. A failure leaves the file empty (nothing exempt) and returns 1.
conv_exempt_list() {
	local out
	if out="$("$(conv_path /opt/neo/node/bin/node)" "$(conv_path /opt/neo/current/app/dist/statelock/cli-main.js)" conversion-exempt 2>&1)"; then
		printf '%s\n' "$out" | grep -E '^(stack|volume) [A-Za-z0-9][A-Za-z0-9_.-]*$' >"$1" || true
		return 0
	fi
	: >"$1"
	conv_warn "neo could not say which stacks have nothing to back up ($out): no stack is exempt from the backup check"
	return 1
}

# The volume folders below <base>/var/lib/docker/volumes that the list does not name (one per line).
conv_unlisted_volumes() { # base list
	local d n
	for d in "$1"/var/lib/docker/volumes/*/; do
		[ -d "$d" ] || continue
		n="$(basename "$d")"
		grep -qxF "volume $n" "$2" 2>/dev/null || printf '%s\n' "$n"
	done
}

# conv_backup_check <base: a folder that holds var/lib/neo/neo.db and etc/libvirt/qemu> <live: 1 when neo is running on it> [exempt list file]
# Sets CONV_BACKUP_MISSING and CONV_BACKUP_EXEMPT (one "stack NAME" or "VM NAME" per line) and CONV_BACKUP_ERROR, and CONV_BACKUP_ELSEWHERE: the apps on
# another computer (stack.box), comma separated. Their data is not on this disk and neod does not back them up, so they are not asked for.
# Returns 0 when nothing is missing, 1 when something is, 2 when the records cannot be read.
# A stopped root is read from a COPY of neo.db with its -wal and -shm (a neo that was stopped without a checkpoint keeps its newest rows only in the
# -wal, which an immutable open ignores); a running neo is opened in place, read only.
conv_backup_check() {
	local base="$1" live="${2:-0}" exempt="${3:-}" db dbfile tmp="" now cutoff newest out line name flag xml uuid n ext rc=0 unlisted=""
	CONV_BACKUP_MISSING=""
	CONV_BACKUP_EXEMPT=""
	CONV_BACKUP_ERROR=""
	CONV_BACKUP_ELSEWHERE=""
	if [ -n "$exempt" ] && [ -f "$exempt" ]; then
		unlisted="$(conv_unlisted_volumes "$base" "$exempt" | tr '\n' ' ')"
	fi
	command -v sqlite3 >/dev/null 2>&1 || {
		CONV_BACKUP_ERROR="sqlite3 is not installed here"
		return 2
	}
	db="$base/var/lib/neo/neo.db"
	[ -f "$db" ] || {
		CONV_BACKUP_ERROR="there is no neo database at $db"
		return 2
	}
	dbfile="$db"
	if [ "$live" != 1 ]; then
		tmp="$(mktemp -d)"
		cp -p "$db" "$tmp/neo.db" || {
			rm -rf "$tmp"
			CONV_BACKUP_ERROR="neo.db could not be copied"
			return 2
		}
		for ext in -wal -shm; do
			[ ! -f "$db$ext" ] || cp -p "$db$ext" "$tmp/neo.db$ext" || {
				rm -rf "$tmp"
				CONV_BACKUP_ERROR="neo.db$ext could not be copied"
				return 2
			}
		done
		dbfile="$tmp/neo.db"
	fi
	now="$(conv_now)"
	cutoff=$(((now - CONV_BACKUP_MAX_AGE_HOURS * 3600) * 1000))
	# The cutoff comes from the clock of this system, and the live stick takes the NUC's RTC as it is (a flat CMOS battery, a BIOS reset): a clock that
	# is behind moves the cutoff back, and a backup that is days old counts as recent (final review M4). A backup newer than the clock proves the clock
	# is wrong; the check does not go on with it.
	newest="$(sqlite3 -readonly "$dbfile" "SELECT MAX(t) FROM (SELECT MAX(at) AS t FROM docker_backup_run UNION ALL SELECT MAX(finished_at) FROM vm_backup);" 2>&1)" || {
		CONV_BACKUP_ERROR="the backup records could not be read from $db: $newest"
		[ -z "$tmp" ] || rm -rf "$tmp"
		return 2
	}
	if [[ "$newest" =~ ^[0-9]+$ ]] && [ "$newest" -gt $((now * 1000)) ]; then
		CONV_BACKUP_ERROR="the clock of this system says $(conv_utc "$now"), which is earlier than the newest backup in neo's records ($(conv_utc $((newest / 1000)))): the $CONV_BACKUP_MAX_AGE_HOURS hour check would count old backups as recent. Set the clock first (date -u -s 'YYYY-MM-DD HH:MM:SS', or timedatectl set-time), then run this again"
		[ -z "$tmp" ] || rm -rf "$tmp"
		return 2
	fi
	out="$(sqlite3 -readonly "$dbfile" "SELECT s.name, EXISTS (SELECT 1 FROM backup_stack b WHERE b.stack_id = s.id AND json_valid(b.config) AND json_extract(b.config, '\$.projectDir') = 0 AND NOT EXISTS (SELECT 1 FROM json_tree(b.config, '\$.volumes') t WHERE t.key = 'enabled' AND t.atom = 1) AND NOT EXISTS (SELECT 1 FROM json_tree(b.config, '\$.unnamed') t WHERE t.key = 'enabled' AND t.atom = 1) AND NOT EXISTS (SELECT 1 FROM json_tree(b.config, '\$.dumps') t WHERE t.key = 'enabled' AND t.atom = 1) AND NOT EXISTS (SELECT 1 FROM json_tree(b.config, '\$.bindMounts') t WHERE t.key = 'enabled' AND t.atom = 1)) FROM stack s WHERE s.box = 'local' AND NOT EXISTS (SELECT 1 FROM docker_backup_run r WHERE r.stack_id = s.id AND r.kind = 'backup' AND r.result = 'succeeded' AND r.at >= $cutoff) ORDER BY s.name;" 2>&1)" || {
		CONV_BACKUP_ERROR="the backup records could not be read from $db: $out"
		[ -z "$tmp" ] || rm -rf "$tmp"
		return 2
	}
	CONV_BACKUP_ELSEWHERE="$(sqlite3 -readonly "$dbfile" "SELECT group_concat(name, ', ') FROM (SELECT name FROM stack WHERE box <> 'local' ORDER BY name);" 2>/dev/null || true)"
	while IFS='|' read -r name flag; do
		[ -n "$name" ] || continue
		if [ "$flag" = 1 ] && [ -n "$exempt" ] && grep -qxF "stack $name" "$exempt" 2>/dev/null && [ -z "$unlisted" ]; then
			CONV_BACKUP_EXEMPT="$CONV_BACKUP_EXEMPT
  stack $name (every volume and the project folder are switched off in its backup settings: nothing to back up)"
		elif [ "$flag" = 1 ]; then
			# the stored settings switch everything off, but neo's own rule did not say "nothing to back up" in phase 1 (a volume the settings do not
			# name is backed up), or a volume appeared since phase 1
			CONV_BACKUP_MISSING="$CONV_BACKUP_MISSING
  stack $name (its stored settings switch everything off, but neo did not confirm in phase 1 that it has nothing to back up: a volume the settings do not name is still backed up${unlisted:+; volumes made since phase 1: $unlisted})"
		else
			CONV_BACKUP_MISSING="$CONV_BACKUP_MISSING
  stack $name"
		fi
	done <<<"$out"
	for xml in "$base"/etc/libvirt/qemu/*.xml; do
		[ -f "$xml" ] || continue
		uuid="$(sed -n 's:.*<uuid>\([^<]*\)</uuid>.*:\1:p' "$xml" | head -n 1)"
		name="$(sed -n 's:.*<name>\([^<]*\)</name>.*:\1:p' "$xml" | head -n 1)"
		if ! [[ "$uuid" =~ ^[0-9a-fA-F-]{36}$ ]]; then
			CONV_BACKUP_ERROR="$xml has no readable UUID: the backup of that VM cannot be checked"
			rc=2
			break
		fi
		n="$(sqlite3 -readonly "$dbfile" "SELECT COUNT(*) FROM vm_backup WHERE machine_uuid = '$uuid' AND state = 'succeeded' AND finished_at >= $cutoff;" 2>&1)" || {
			CONV_BACKUP_ERROR="the backup records could not be read from $db: $n"
			rc=2
			break
		}
		[ "${n:-0}" -gt 0 ] || CONV_BACKUP_MISSING="$CONV_BACKUP_MISSING
  VM ${name:-$uuid}"
	done
	[ -z "$tmp" ] || rm -rf "$tmp"
	[ "$rc" = 0 ] || return "$rc"
	[ -z "$CONV_BACKUP_MISSING" ] || return 1
	return 0
}

# Phase 1: the same check as a warning (the visit refuses; this is only so that the visit is not the first place it is found out).
conv_backup_warn() { # base [exempt list file: asked from neo when not given]
	local rc=0 list="${2:-}" tmp=""
	if [ -z "$list" ]; then
		tmp="$(mktemp)"
		list="$tmp"
		conv_exempt_list "$list" || true
	fi
	conv_backup_check "$1" 1 "$list" || rc=$?
	[ -z "$tmp" ] || rm -f "$tmp"
	case "$rc" in
	0) conv_note "backup records: every stack and VM has a successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old" ;;
	1) conv_warn "these have no successful backup less than $CONV_BACKUP_MAX_AGE_HOURS hours old in neo's records:$CONV_BACKUP_MISSING
The visit (convert.sh) REFUSES until each has one: back them up in neo (Backups) before the visit, or delete what you do not need." ;;
	*) conv_warn "$CONV_BACKUP_ERROR. The backup records are checked again at the visit, where a failure stops the conversion." ;;
	esac
	[ -z "$CONV_BACKUP_EXEMPT" ] || conv_note "not counted (nothing to back up):$CONV_BACKUP_EXEMPT"
	[ -z "$CONV_BACKUP_ELSEWHERE" ] || conv_note "not checked, these apps are on another computer: $CONV_BACKUP_ELSEWHERE"
	return 0
}

conv_drop_caches() {
	sync
	if [ -w "$(conv_path /proc/sys/vm/drop_caches)" ]; then printf '3' >"$(conv_path /proc/sys/vm/drop_caches)" 2>/dev/null || true; fi
}

# ---- what phase 1 checks on the running host before it touches the USB disk (MUST-PROVE P4, P5, P6, P10) ----
# conv_host_preflight <bind list> <tools folder>: prints one line per problem; returns 1 when there is one.
conv_host_preflight() {
	local list="$1" tools="$2" kind target mnt out bad=0 entries
	# a previous visit stopped inside the window: this root is half emptied and the USB volume holds the only full copy (review 10, N1)
	if [ -e "$(conv_path "$CONV_WINDOW_ROOT_FILE")" ] || [ -L "$(conv_path "$CONV_WINDOW_ROOT_FILE")" ]; then
		printf 'this root carries the marker %s (STATE=%s): a previous conversion stopped inside its window (the state is gone from this disk, or part of it, and the USB volume holds the only full copy), or a rollback stopped just before its end. Nothing may be copied from here to the USB volume. Boot the live stick and run rollback.sh (docs/encrypted-state.md; after a finished rollback it only clears the leftover markers), then start again.\n' "$CONV_WINDOW_ROOT_FILE" "$(conv_window_state "$(conv_path "$CONV_WINDOW_ROOT_FILE")")"
		return 1
	fi
	# the lock page's certificate, ssh and sshd (the lockout check of install/lib.sh)
	if ! out="$(bash "$tools/readable-root.sh" check 2>&1)"; then
		printf '%s\n' "$out"
		bad=1
	fi
	# the backup repository (a host with the state lock never writes plain VM backups; the header backup goes to the same share)
	if ! out="$("$(conv_path /opt/neo/node/bin/node)" "$(conv_path /opt/neo/current/app/dist/statelock/cli-main.js)" conversion-check 2>&1)"; then
		printf '%s\n' "$out"
		bad=1
	fi
	# the layout phase 2 needs, and that the shrink will fit (review 9, C1, m6)
	if ! out="$(conv_layout_problems "$(conv_state_kib "$list")")"; then
		printf '%s\n' "$out"
		bad=1
	fi
	# every bind target on the root filesystem: a separate /var or /home partition is not supported (review 3, p3)
	entries="$(conv_bind_entries "$list")"
	while read -r kind target; do
		[ -e "$(conv_path "$target")" ] || continue
		mnt="$(findmnt -no TARGET -T "$(conv_path "$target")" 2>/dev/null | head -n 1 || true)"
		if [ "$mnt" != "$(conv_path /)" ] && [ "$mnt" != / ]; then
			printf '%s is on its own file system (%s): the conversion needs every state path on the root file system. Nothing was changed.\n' "$target" "${mnt:-unknown}"
			bad=1
		fi
	done <<<"$entries"
	return "$bad"
}

# A swap that is not a file (a partition, by device name, UUID= or LABEL=) stays active on the converted host and writes memory in plaintext, and
# a swap partition after the root blocks the shrink (review 9, m6). Prints one line per such entry of an fstab.
conv_swap_problems() { # fstab file
	[ -f "$1" ] || return 0
	awk '$1 !~ /^#/ && NF >= 3 && $3 == "swap" && ($1 !~ /^\// || $1 ~ /^\/dev\//) { printf "the swap %s in /etc/fstab is not a file: the conversion supports only a swap file (a swap partition would hold memory in plaintext)\n", $1 }' "$1"
}

# What phase 2 needs from the disk, checked in phase 1 too so that the visit is not the first place it fails (review 9, C1): the root is a
# partition of a GPT disk and the last one, the root without the state fits the target size with a margin, there is room behind the shrunk root
# for the volume and the swapfile, and no swap partition. Prints one line per problem; returns 1 when there is one.
conv_layout_problems() { # state KiB
	local swaps state_kib="$1" root_src disk type pttype pname ptype pstart psize name root_start=0 root_found=0 later=0 disk_bytes used_kib need free bad=0
	local target_bytes=$((CONV_TARGET_ROOT_GIB * 1024 * 1024 * 1024)) margin=$((17 * 1024 * 1024))
	root_src="$(findmnt -no SOURCE / | head -n 1)"
	type="$(conv_lsfield TYPE "$root_src")"
	# the name too: lsblk says `part` for a partition of a RAID array (/dev/md0p1)
	if [ "$type" != part ] || ! conv_device_name_ok "$root_src"; then
		printf 'the root file system is on %s (%s), not on a plain partition of a disk: the conversion cannot shrink it\n' "${root_src:-unknown}" "${type:-unknown}"
		return 1
	fi
	disk="$(conv_parent_disk "$root_src")"
	pttype="$(conv_lsfield PTTYPE "$disk")"
	if [ "$pttype" != gpt ]; then
		printf '%s has a %s partition table; only GPT is supported\n' "$disk" "${pttype:-unknown}"
		bad=1
	fi
	name="$(basename "$root_src")"
	while read -r pname ptype pstart psize; do
		[ "$ptype" = part ] && [ -n "$psize" ] || continue
		if [ "$pname" = "$name" ]; then
			root_start=$((pstart * 512))
			root_found=1
		fi
	done < <(lsblk -bnro NAME,TYPE,START,SIZE "$disk" 2>/dev/null || true)
	if [ "$root_found" != 1 ]; then
		printf 'cannot read the start of %s from lsblk\n' "$root_src"
		return 1
	fi
	while read -r pname ptype pstart psize; do
		[ "$ptype" = part ] && [ -n "$psize" ] && [ "$pname" != "$name" ] || continue
		[ $((pstart * 512)) -gt "$root_start" ] && later=1
	done < <(lsblk -bnro NAME,TYPE,START,SIZE "$disk" 2>/dev/null || true)
	if [ "$later" = 1 ]; then
		printf '%s is not the last partition of %s: there is data behind it, so it cannot be shrunk and followed by a new partition\n' "$root_src" "$disk"
		bad=1
	fi
	used_kib="$(df -kP "$(conv_path /)" | awk 'NR == 2 { print $3 }')"
	# the root without the state paths, plus a quarter and 2 GiB, must fit the target (the state itself lives in the new volume)
	need=$(((used_kib - state_kib) * 125 / 100 + 2 * 1024 * 1024))
	[ "$need" -gt 0 ] || need=$((2 * 1024 * 1024))
	if [ "$need" -gt $((CONV_TARGET_ROOT_GIB * 1024 * 1024)) ]; then
		printf 'the root uses %s KiB, %s KiB of it is state that moves to the volume; the rest with a margin (%s KiB) does not fit in %s GiB\n' "$used_kib" "$state_kib" "$need" "$CONV_TARGET_ROOT_GIB"
		bad=1
	fi
	disk_bytes="$(lsblk -bdno SIZE "$disk" | head -n 1 | tr -d '[:space:]')"
	free=$((${disk_bytes:-0} - root_start - target_bytes - margin))
	if [ "$free" -lt $((state_kib * 1024 * 13 / 10 + (CONV_SWAP_GIB + 4) * 1024 * 1024 * 1024)) ]; then
		printf 'after shrinking the root to %s GiB only %s bytes are left for the encrypted volume; the state needs 1.3 x %s KiB plus a %s GiB swapfile and 4 GiB of room\n' "$CONV_TARGET_ROOT_GIB" "$free" "$state_kib" "$CONV_SWAP_GIB"
		bad=1
	fi
	swaps="$(conv_swap_problems "$(conv_path /etc/fstab)")"
	if [ -n "$swaps" ]; then
		printf '%s\n' "$swaps"
		bad=1
	fi
	return "$bad"
}

# The size of the state paths in KiB (du -skx of every existing target, summed).
conv_state_kib() { # list
	local list="$1" kind target total=0 kib entries
	entries="$(conv_bind_entries "$list")"
	while read -r kind target; do
		[ -e "$(conv_path "$target")" ] || continue
		kib="$(du -skx "$(conv_path "$target")" 2>/dev/null | awk '{ print $1 }' || true)"
		total=$((total + ${kib:-0}))
	done <<<"$entries"
	printf '%s' "$total"
}

# ---- copying ----
# conv_sync_entry <kind> <source base> <destination base> <target> <delete: 0|1>
# rsync -aHAX -x --numeric-ids --sparse of one bind target from <source base><target> to <destination base><target>. `-x` keeps rsync inside
# the root file system (the NAS shares below /mnt/neo and the overlay mounts of running containers are not copied); `--delete` only in the final
# pass and only below the destination's own copy of that target. Exit 24 (files vanished while copying: logs, temp files) is not an error.
conv_sync_entry() {
	local kind="$1" src="$2" dst="$3" target="$4" delete="$5" rc=0 flags=(-aHAX --numeric-ids --sparse)
	case "$dst" in /?*) ;; *) conv_die "the destination of the copy is not an absolute path: $dst" ;; esac
	case "$target" in /?*) ;; *) conv_die "bad target in the bind list: $target" ;; esac
	if [ "$kind" = dir ]; then
		flags+=(-x)
		[ "$delete" != 1 ] || flags+=(--delete)
		mkdir -p "$dst$target"
		rsync "${flags[@]}" -- "$src$target/" "$dst$target/" || rc=$?
	else
		mkdir -p "$(dirname "$dst$target")"
		rsync "${flags[@]}" -- "$src$target" "$dst$target" || rc=$?
	fi
	if [ "$rc" -ne 0 ] && [ "$rc" -ne 24 ]; then
		conv_die "rsync of $target failed (exit $rc). Nothing was deleted from the source."
	fi
}

# conv_sync_all <list> <source base> <destination base> <delete> [prune]
# With prune=1 (the final sync to the USB volume) a target that is gone from the source is removed from the destination too: a copy of an earlier
# pass must not outlive the folder it was a copy of.
conv_sync_all() {
	local list="$1" src="$2" dst="$3" delete="$4" prune="${5:-0}" kind target entries
	entries="$(conv_bind_entries "$list")"
	while read -r kind target; do
		[ -e "$src$target" ] || {
			if [ "$prune" = 1 ] && [ -n "$dst" ] && [ "$dst" != / ] && { [ -e "$dst$target" ] || [ -L "$dst$target" ]; }; then
				conv_note "$target is gone from the source: its old copy is removed"
				rm -rf -- "${dst:?}$target"
			else
				conv_note "$target does not exist here, skipped"
			fi
			continue
		}
		conv_note "copying $target"
		conv_sync_entry "$kind" "$src" "$dst" "$target" "$delete"
	done <<<"$entries"
}

# conv_sync_named <diff file of manifest.sh verify --diff-out> <source base> <destination base>
# rsync rests on size and modification time: a file that changed and kept both (a restore that preserves times) is not copied again, and the
# manifest, built from the source, then names it. Only the paths the diff names are copied again, with a full checksum (review 9, m3).
# Prints the number of paths; 0 means the diff names nothing that can be copied.
conv_sync_named() {
	local diff="$1" src="$2" dst="$3" list n
	list="$(mktemp)"
	awk -F'\t' '/^< F/ { print $4 } /^< T/ { print $8 } /^< X/ { print $2 } /^< L/ { print $3 }' "$diff" | sort -u >"$list"
	n="$(grep -c . "$list" || true)"
	if [ "${n:-0}" -gt 0 ]; then
		conv_note "copying $n named paths again with a full checksum"
		rsync -aHAX --numeric-ids --sparse --checksum --files-from="$list" -- "$src/" "$dst/" || {
			rm -f "$list"
			return 1
		}
	fi
	rm -f "$list"
	printf '%s' "${n:-0}"
}

# ---- stopping and starting the host's services (copy.sh, the system move) ----
# conv_units_to_stop <units.list>: the active units of the list, last first, as one line "a b c ".
# conv_stop_units <units...> records them in CONV_STOPPED_UNITS and sets CONV_SERVICES_STOPPED=1 BEFORE the first stop, so a stop that fails half-way is
# still undone by conv_restart_services; it dies when a unit is still active afterwards. conv_shut_down_vms shuts every running VM down with ACPI
# (CONV_STOPPED_VMS) and dies when one does not stop in NEO_CONV_VM_WAIT_SECONDS (default 180).
CONV_STOPPED_UNITS=()
CONV_STOPPED_VMS=()
CONV_SERVICES_STOPPED=0

conv_units_to_stop() { # units.list
	local entries unit out=""
	entries="$(grep -Ev '^[[:space:]]*(#|$)' "$1" | awk '{ a[NR] = $0 } END { for (i = NR; i > 0; i--) print a[i] }' || true)"
	while read -r unit _; do
		[ -n "$unit" ] || continue
		if systemctl is-active --quiet -- "$unit" 2>/dev/null; then out="$out$unit "; fi
	done <<<"$entries"
	printf '%s' "$out"
}

conv_running_vms() { virsh list --name 2>/dev/null | grep -v '^[[:space:]]*$' || true; }

conv_running_jobs() { systemctl list-units --no-legend --plain --state=active 'neo-job-*' 2>/dev/null | awk '{ print $1 }' || true; }

conv_shut_down_vms() {
	local vm waited vms
	vms="$(conv_running_vms)"
	[ -n "$vms" ] || return 0
	# set before the first shutdown, like conv_stop_units: a VM that does not stop in time ends the run, and the VMs that did stop must be started again
	CONV_SERVICES_STOPPED=1
	while read -r vm; do
		[ -n "$vm" ] || continue
		conv_note "shutting down the VM $vm (ACPI)"
		virsh shutdown "$vm" >/dev/null 2>&1 || true
		CONV_STOPPED_VMS+=("$vm")
	done <<<"$vms"
	waited=0
	while [ -n "$(conv_running_vms)" ]; do
		if [ "$waited" -ge "${NEO_CONV_VM_WAIT_SECONDS:-180}" ]; then
			conv_die "these VMs did not shut down in time: $(conv_running_vms | tr '\n' ' '). Shut them down in neo (or in the guest), then run this again. No unit was stopped; the VMs that did shut down are started again. A VM named here that stops later stays off: start it in neo (or with virsh start <name>)."
		fi
		sleep "${NEO_CONV_POLL_SECONDS:-5}"
		waited=$((waited + ${NEO_CONV_POLL_SECONDS:-5}))
	done
}

conv_stop_units() { # units...
	local unit
	for unit in "$@"; do
		CONV_STOPPED_UNITS+=("$unit")
	done
	CONV_SERVICES_STOPPED=1
	for unit in "$@"; do
		conv_note "stopping $unit"
		systemctl stop -- "$unit" || true
	done
	for unit in "$@"; do
		if systemctl is-active --quiet -- "$unit" 2>/dev/null; then
			conv_die "$unit is still running after the stop: the final pass is not consistent. The services are started again."
		fi
	done
}

conv_restart_services() {
	local unit i vm running
	[ "$CONV_SERVICES_STOPPED" = 1 ] || return 0
	conv_say "starting the services again"
	for ((i = ${#CONV_STOPPED_UNITS[@]} - 1; i >= 0; i--)); do
		unit="${CONV_STOPPED_UNITS[$i]}"
		systemctl start -- "$unit" || conv_warn "$unit could not be started; start it by hand"
	done
	running="$(conv_running_vms)"
	for vm in ${CONV_STOPPED_VMS[@]+"${CONV_STOPPED_VMS[@]}"}; do
		# a VM that never stopped (the one that ended the shutdown) is running: nothing to start
		if grep -qxF -- "$vm" <<<"$running"; then
			conv_warn "the VM $vm was still shutting down and is not started; if it has stopped by now, start it in neo (or: virsh start $vm)"
			continue
		fi
		virsh start "$vm" >/dev/null 2>&1 || conv_warn "the VM $vm could not be started; start it in neo"
	done
	CONV_SERVICES_STOPPED=0
}
