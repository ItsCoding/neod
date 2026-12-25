#!/bin/sh
# A fake GPT disk for the stand-ins (sourced by the `effect` snippets of the stub; POSIX sh). The table is $STUB_STATE/table, in the form `sfdisk -d` prints
# it; the kernel's view is the fake /sys/class/block/<name>/{start,size,partition} under $NEO_PREBOOT_ROOT, which only `partx` brings up to date (like the
# real thing when the disk has a mounted partition and sfdisk runs with --no-reread).
#
#   fd_sfdisk "$@"    after an sfdisk call: -N <n> replaces a partition by the script on stdin, --append adds one
#   fd_partx "$@"     after partx -u / -a: the kernel's view is the table
#   fd_dump           what `sfdisk -d` prints (the stub is told to print the table file)
T="$STUB_STATE/table"

fd_field() { # line field
	printf '%s' "$1" | sed -n 's/.*[ ,]'"$2"'= *\([^,]*\).*/\1/p' | sed 's/ *$//'
}

fd_sfdisk() {
	_n=""
	_append=0
	_disk=""
	_prev=""
	for _a in "$@"; do
		case "$_prev" in -N) _n="$_a" ;; esac
		case "$_a" in --append) _append=1 ;; esac
		_prev="$_a"
		_disk="$_a"
	done
	# the stub saved what the call read on stdin
	_count="$(cat "$STUB_STATE/count/sfdisk")"
	_script="$(cat "$STUB_STATE/stdin/sfdisk.$_count" 2>/dev/null | head -n 1)"
	[ -n "$_script" ] || return 0
	if [ -n "$_n" ]; then
		_dev="$_disk$_n"
		grep -v "^$_dev :" "$T" >"$T.new"
		printf '%s : %s\n' "$_dev" "$_script" >>"$T.new"
		mv "$T.new" "$T"
	elif [ "$_append" = 1 ]; then
		_max="$(sed -n "s|^$_disk\([0-9]*\) :.*|\1|p" "$T" | sort -n | tail -n 1)"
		printf '%s%s : %s\n' "$_disk" "$((_max + 1))" "$_script" >>"$T"
	fi
}

fd_partx() {
	_disk=""
	for _a in "$@"; do _disk="$_a"; done
	grep "^${_disk}[0-9]* :" "$T" | while IFS= read -r _line; do
		_dev="${_line%% :*}"
		_name="$(basename "$_dev")"
		_num="${_dev#"$_disk"}"
		_sys="$NEO_PREBOOT_ROOT/sys/class/block/$_name"
		mkdir -p "$_sys"
		# devtmpfs makes the node with the partition
		[ -e "$_dev" ] || : >"$_dev"
		fd_field "$_line" start >"$_sys/start"
		fd_field "$_line" size >"$_sys/size"
		echo "$_num" >"$_sys/partition"
	done
}
