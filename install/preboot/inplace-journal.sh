#!/bin/sh
# The step record of the in-place encryption: one flat JSON line on the ESP (EFI/neod/inplace.json). POSIX sh: it is sourced by the running system
# (inplace-lib.sh, bash) and by the unlock environment (inplace-boot.sh, busybox ash), so both read and write the record with the same code.
# docs/encrypt-in-place.md.
#
#   {"version":1,"step":"split-resizing","partUuid":"...","fsUuid":"...","bootMiB":1024,"at":1766300000000, ...}
#
# Steps: split-requested split-resizing split-partitioning split-done split-finished split-refused
#        encrypt-requested encrypt-initializing encrypt-running encrypt-finished encrypt-refused
#
# A value is a number, true, false or a word of [A-Za-z0-9._:/ ()=-] (anything else becomes `_`): no quote, comma, backslash, brace or `&`, so
# sed can read and replace a value without escaping. The file is replaced atomically (`.new`, sync, rename, sync): on a FAT ESP a cut leaves
# the old line or the new one, never a half line, and ij_recover takes a complete `.new` when the file itself is unreadable.

ij_clean() { printf '%s' "$1" | LC_ALL=C tr -c 'A-Za-z0-9._:/ ()=-' '_'; }

# ij_fmt VALUE: numbers and true/false bare, everything else quoted
ij_fmt() {
	case "$1" in
	'' | *[!0-9]*)
		case "$1" in
		true | false) printf '%s' "$1" ;;
		*) printf '"%s"' "$(ij_clean "$1")" ;;
		esac
		;;
	*) printf '%s' "$1" ;;
	esac
}

# ij_get FILE KEY: the value without quotes; empty (and exit 1) when the file or the key is not there
ij_get() {
	[ -f "$1" ] || return 1
	_ij_v="$(sed -n 's/.*"'"$2"'":\([^,}]*\).*/\1/p' "$1" | head -n 1)"
	[ -n "$_ij_v" ] || return 1
	printf '%s' "$_ij_v" | sed 's/^"//; s/"$//'
}

# ij_write FILE KEY VALUE [KEY VALUE ...]: replaces the whole record atomically (the keys in the given order)
ij_write() {
	_ij_f="$1"
	shift
	_ij_out=""
	while [ $# -ge 2 ]; do
		_ij_out="$_ij_out${_ij_out:+,}\"$1\":$(ij_fmt "$2")"
		shift 2
	done
	mkdir -p "$(dirname "$_ij_f")" || return 1
	printf '{%s}\n' "$_ij_out" >"$_ij_f.new" || return 1
	sync
	mv -f "$_ij_f.new" "$_ij_f" || return 1
	sync
}

# ij_set FILE KEY VALUE [KEY VALUE ...]: changes or adds keys of the record, atomically; the other keys stay
ij_set() {
	_ij_f="$1"
	shift
	[ -f "$_ij_f" ] || return 1
	_ij_text="$(cat "$_ij_f")"
	while [ $# -ge 2 ]; do
		_ij_new="$(ij_fmt "$2")"
		if printf '%s' "$_ij_text" | grep -q "\"$1\":"; then
			_ij_text="$(printf '%s' "$_ij_text" | sed 's|"'"$1"'":[^,}]*|"'"$1"'":'"$_ij_new"'|')"
		else
			_ij_text="$(printf '%s' "$_ij_text" | sed 's|}[[:space:]]*$|,"'"$1"'":'"$_ij_new"'}|')"
		fi
		shift 2
	done
	printf '%s\n' "$_ij_text" >"$_ij_f.new" || return 1
	sync
	mv -f "$_ij_f.new" "$_ij_f" || return 1
	sync
}

# ij_recover FILE: a cut between the write of `.new` and the rename leaves a complete `.new`: take it when the record itself has no step
ij_recover() {
	if ij_get "$1" step >/dev/null 2>&1; then return 0; fi
	if ij_get "$1.new" step >/dev/null 2>&1 && [ "$(wc -l <"$1.new" | tr -d ' ')" = 1 ]; then
		mv -f "$1.new" "$1" && sync
	fi
	return 0
}

# the steps (names only; the record's `step` is always one of them)
ij_step_is_split_active() { case "$1" in split-requested | split-resizing | split-partitioning) return 0 ;; esac; return 1; }
ij_step_is_encrypt_active() { case "$1" in encrypt-requested | encrypt-initializing | encrypt-running) return 0 ;; esac; return 1; }
