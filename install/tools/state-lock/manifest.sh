#!/usr/bin/env bash
# The manifest of the state paths (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 7): for every bind target of the list, the
# number of files and bytes and the sha256 of every regular file, every link and its target, and for every entry its type, mode, owner, hard link
# count and device number plus its extended attributes (which carry ACLs and file capabilities). Built from one tree, verified against another by
# building the same manifest there and comparing the two line by line.
#
# Sparseness is not part of it: rsync --sparse turns every run of zeros into a hole, so the allocated size of a copy is allowed to differ while the
# content (the sha256) is the same. Nor is a difference in the hard-link count of a regular file ALONE a failure of `verify`: rsync -H joins links
# only within one call (one bind target), so a file linked to a file in another target, or outside every target, is a separate file on the copy.
# `verify` reports those paths (the first ten) and exits 0 when nothing else differs (review 10, m-G; docs/encrypted-state.md).
#
#   manifest.sh build  --base DIR --list binds.list [--volatile "/var/log /var/tmp"]      prints the manifest on stdout
#   manifest.sh verify --base DIR --list binds.list --manifest FILE [--volatile ...] [--diff-out FILE]
#                                                                                         exit 0 only when the tree matches; the whole diff to FILE
#
# `--base` is the folder that holds the targets: `/` for the live host, `<staging>/binds` for the USB volume or the new volume (the
# source of /var/lib/neo is <base>/var/lib/neo). A target below a mount point of the base is not followed (find -xdev, as rsync -x).
# A path under `--volatile` is not hashed (logs and temp files change while the host runs): its line is only `V <path>`.
# A file name with a tab, newline or carriage return cannot be recorded: the build stops and names it (fail closed).
#
# Format (tab separated, sorted with LC_ALL=C):
#   #neo-manifest v2
#   D <target> <files> <bytes>       per target: regular files and their bytes (without volatile paths)
#   F <size> <sha256> <path>         per regular file
#   L <target of the link> <path>    per symbolic link
#   T <type> <mode> <uid> <gid> <nlink> <rdev> <path>   per entry (f d l c b p s); "-" where it does not apply (mode of a link, nlink of a
#                                    folder, rdev of anything but a device). A lost Docker whiteout (a char device 0:0) shows here
#   X <path> <name=hexvalue;...>     per entry that has extended attributes (getfattr -m -: user, trusted, security, ACLs)
#   V <path>                         a volatile folder or file: only its existence counts
#   M <target>                       the target is missing in the base
set -euo pipefail
export LC_ALL=C

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/common.sh"

TAB=$'\t'

sha_lines() { # reads NUL separated paths on stdin, prints "<sha256>  <path>" lines (path decoded)
	local line hash name raw
	# shellcheck disable=SC2046
	xargs -0 -n 64 $(conv_sha256_cmd) -- | while IFS= read -r line; do
		raw=0
		if [ "${line:0:1}" = "\\" ]; then
			raw=1
			line="${line:1}"
		fi
		hash="${line:0:64}"
		name="${line:66}"
		if [ "$raw" = 1 ]; then
			name="${name//\\\\/$'\x01'}"
			name="${name//\\n/$'\n'}"
			name="${name//$'\x01'/\\}"
		fi
		printf '%s\t%s\n' "$hash" "$name"
	done
}

size_lines() { # NUL separated paths on stdin -> "<size>\t<path>"
	local line size name
	xargs -0 -n 64 wc -c | while IFS= read -r line; do
		line="${line#"${line%%[![:space:]]*}"}"
		size="${line%% *}"
		name="${line#* }"
		# the summary line of wc is "<n> total"; every real path is absolute
		[ "$name" = total ] && continue
		printf '%s\t%s\n' "$size" "$name"
	done
}

# Type, mode, owner, hard links and device number of NUL separated paths on stdin: "<type>|<mode>|<uid>|<gid>|<nlink>|<rdev>|<path>"
stat_lines() {
	if stat -c %a / >/dev/null 2>&1; then
		xargs -0 -n 64 stat -c '%F|%a|%u|%g|%h|%t:%T|%n' --
	else
		xargs -0 -n 64 stat -f '%HT|%Lp|%u|%g|%l|%Hr:%Lr|%N'
	fi
}

# T lines from the stat lines
t_lines() { # base
	local base="$1" kind mode uid gid nlink rdev path t
	while IFS='|' read -r kind mode uid gid nlink rdev path; do
		case "$(printf '%s' "$kind" | tr '[:upper:]' '[:lower:]')" in
		*regular*) t=f ;;
		*directory*) t=d; nlink=- ;;
		*symbolic*) t=l; mode=-; nlink=- ;;
		*character*) t=c ;;
		*block*) t=b ;;
		*fifo*) t=p ;;
		*socket*) t=s ;;
		*) t='?' ;;
		esac
		case "$t" in c | b) ;; *) rdev=- ;; esac
		printf 'T\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$t" "$mode" "$uid" "$gid" "$nlink" "$rdev" "${path#"$base"}"
	done
}

# X lines: the extended attributes of the entries named in a NUL separated list (the live system's getfattr; a host without it is refused, the
# tests skip it). Not `getfattr -R`: that walks into every file system below the target (a NAS share under /mnt/neo, over the network, with ACLs
# that the copy does not have); the list is the one `find -xdev` made (review 10, m-A), so a path that is not part of the manifest is never asked.
# The folder a share is mounted on is on that list, and an NFSv4 or SMB share answers for it with an ACL of its own (`system.nfs4_acl`,
# `system.cifs_acl`): no local file system has that attribute and nothing can copy it, so it is left out.
x_lines() { # base list0
	local base="$1" list0="$2"
	if ! command -v getfattr >/dev/null 2>&1; then
		[ "${NEO_CONV_TESTING:-}" = 1 ] && return 0
		printf 'manifest: getfattr is missing (package attr): the extended attributes cannot be recorded\n' >&2
		return 3
	fi
	[ -s "$list0" ] || return 0
	# a file that vanished between the walk and the call (a log) is not an error: both sides are compared, and a real difference shows there
	{ xargs -0 -n 256 getfattr -h -d -m - -e hex --absolute-names -- <"$list0" 2>/dev/null || true; } | awk -v base="$base" '
		function flush() { if (path != "" && attrs != "") printf "X\t%s\t%s\n", substr(path, length(base) + 1), attrs; attrs = "" }
		/^# file: / { flush(); path = substr($0, 9); next }
		/^system\.(nfs4|cifs|smb3)_/ { next }
		/^[^#]/ && NF { if (path != "") attrs = attrs (attrs == "" ? "" : ";") $0 }
		END { flush() }'
}

emit_target() { # base kind target volatile
	local base="$1" kind="$2" target="$3" volatile="$4" dir v bad skip
	dir="$base$target"
	if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
		printf 'M\t%s\n' "$target"
		return 0
	fi
	bad="$(find "$dir" -xdev \( -name $'*\t*' -o -name $'*\n*' -o -name $'*\r*' \) -print 2>/dev/null | head -n 3 | tr '\n' ' ' || true)"
	[ -z "$bad" ] || {
		printf 'manifest: a file name below %s has a tab, newline or carriage return and cannot be recorded: %s\n' "$target" "$bad" >&2
		return 3
	}
	local files tmp
	tmp="$(mktemp -d)"
	# the regular files, minus the volatile folders
	if [ "$kind" = file ]; then
		printf '%s\0' "$dir" >"$tmp/files0"
		printf '%s\0' "$dir" >"$tmp/all0"
	else
		find "$dir" -xdev -type f -print0 >"$tmp/files0" || return 3
		find "$dir" -xdev -print0 >"$tmp/all0" || return 3
	fi
	if [ -n "$volatile" ]; then
		: >"$tmp/keep0"
		skip=
		for v in $volatile; do skip="$skip $base$v"; done
		while IFS= read -r -d '' f; do
			local drop=0 s
			for s in $skip; do
				case "$f" in "$s" | "$s"/*) drop=1 ;; esac
			done
			[ "$drop" = 1 ] || printf '%s\0' "$f" >>"$tmp/keep0"
		done <"$tmp/files0"
		mv "$tmp/keep0" "$tmp/files0"
		# the same for the T lines
		: >"$tmp/keep0"
		while IFS= read -r -d '' f; do
			local drop2=0 s2
			for s2 in $skip; do
				case "$f" in "$s2" | "$s2"/*) drop2=1 ;; esac
			done
			[ "$drop2" = 1 ] || printf '%s\0' "$f" >>"$tmp/keep0"
		done <"$tmp/all0"
		mv "$tmp/keep0" "$tmp/all0"
		for v in $volatile; do
			case "$v" in "$target" | "${target%/}/"*) printf 'V\t%s\n' "$v" ;; esac
		done
	fi
	files="$(tr -cd '\0' <"$tmp/files0" | wc -c | tr -d '[:space:]')"
	if [ "$files" -gt 0 ]; then
		sha_lines <"$tmp/files0" | sort -t "$TAB" -k2 >"$tmp/sha" || {
			rm -rf "$tmp"
			return 3
		}
		size_lines <"$tmp/files0" | sort -t "$TAB" -k2 >"$tmp/size" || {
			rm -rf "$tmp"
			return 3
		}
		# join on the path: both are sorted by path
		paste "$tmp/size" "$tmp/sha" | while IFS=$'\t' read -r size path1 hash path2; do
			if [ "$path1" != "$path2" ]; then
				printf 'manifest: the size and hash lists disagree at %s / %s\n' "$path1" "$path2" >&2
				exit 3
			fi
			printf 'F\t%s\t%s\t%s\n' "$size" "$hash" "${path1#"$base"}"
		done >"$tmp/F" || {
			rm -rf "$tmp"
			return 3
		}
		cat "$tmp/F"
		awk -F '\t' -v t="$target" '{ n++; b += $2 } END { printf "D\t%s\t%d\t%d\n", t, n, b }' "$tmp/F"
	else
		printf 'D\t%s\t0\t0\n' "$target"
	fi
	if [ "$kind" = dir ]; then
		# like the F and T lines: a link below a volatile folder is not recorded (Debian has /var/log/README, a link; the copy leaves the folder out)
		find "$dir" -xdev -type l -print0 | while IFS= read -r -d '' l; do
			drop3=0
			for s3 in ${skip:-}; do
				case "$l" in "$s3" | "$s3"/*) drop3=1 ;; esac
			done
			[ "$drop3" = 1 ] || printf 'L\t%s\t%s\n' "$(readlink "$l")" "${l#"$base"}"
		done || {
			rm -rf "$tmp"
			return 3
		}
	fi
	if [ -s "$tmp/all0" ]; then
		stat_lines <"$tmp/all0" | t_lines "$base" || {
			rm -rf "$tmp"
			return 3
		}
	fi
	x_lines "$base" "$tmp/all0" || {
		rm -rf "$tmp"
		return 3
	}
	rm -rf "$tmp"
}

# True when the two manifests are the same once the hard-link count of regular files is left out (and they do differ before that)
only_nlink_differs() { # manifest now
	local a b
	a="$(mktemp)"
	b="$(mktemp)"
	# sorted again: the count is part of the line, so the two files order a changed line differently
	awk -F'\t' -v OFS='\t' '$1 == "T" && $2 == "f" { $6 = "*" } { print }' "$1" | sort >"$a"
	awk -F'\t' -v OFS='\t' '$1 == "T" && $2 == "f" { $6 = "*" } { print }' "$2" | sort >"$b"
	if diff "$a" "$b" >/dev/null; then
		rm -f "$a" "$b"
		return 0
	fi
	rm -f "$a" "$b"
	return 1
}

build() { # base list volatile
	local base="${1%/}" list="$2" volatile="$3" kind target entries
	entries="$(conv_bind_entries "$list")"
	printf '#neo-manifest v2\n'
	{
		while read -r kind target; do
			emit_target "$base" "$kind" "$target" "$volatile" || exit 3
		done <<<"$entries"
	} | sort
}

main() {
	local cmd="${1:-}" base="" list="" manifest="" volatile="" diffout=""
	shift || true
	while [ $# -gt 0 ]; do
		case "$1" in
		--base) base="${2:-}"; shift 2 ;;
		--list) list="${2:-}"; shift 2 ;;
		--manifest) manifest="${2:-}"; shift 2 ;;
		--volatile) volatile="${2:-}"; shift 2 ;;
		--diff-out) diffout="${2:-}"; shift 2 ;;
		*) conv_die "unknown argument: $1" ;;
		esac
	done
	[ -n "$base" ] && [ -n "$list" ] || conv_die "usage: manifest.sh build|verify --base DIR --list binds.list [--manifest FILE] [--volatile \"/var/log\"]"
	case "$cmd" in
	build) build "$base" "$list" "$volatile" ;;
	verify)
		[ -r "$manifest" ] || conv_die "the manifest $manifest cannot be read"
		local now rc=0
		now="$(mktemp)"
		build "$base" "$list" "$volatile" >"$now" || {
			rm -f "$now"
			return 3
		}
		if diff "$manifest" "$now" >"$now.diff"; then
			conv_say "the manifest matches ($(grep -c '^F' "$manifest" || true) files)"
		elif only_nlink_differs "$manifest" "$now"; then
			# a file with more than one hard link that has a link outside the bind targets (or in another target) is copied once per target, so its
			# link count differs on the copy: content, mode, owner and attributes are the same, and rsync -H cannot join links across calls (review 10, m-G)
			conv_say "the manifest matches ($(grep -c '^F' "$manifest" || true) files), except the hard-link count of some paths (below)"
			{
				echo "note: these paths have another hard-link count than in the manifest, and nothing else differs (links that cross a bind target are copied as separate files):"
				grep -E '^[<>] T' "$now.diff" | awk -F'\t' '{ print "  " $8 }' | sort -u | head -n 10
			} >&2
		else
			[ -z "$diffout" ] || cp "$now.diff" "$diffout"
			{
				echo "the tree under $base does not match the manifest:"
				grep -E '^[<>]' "$now.diff" | head -n 20
			} >&2
			rc=1
		fi
		rm -f "$now" "$now.diff"
		return "$rc"
		;;
	*) conv_die "usage: manifest.sh build|verify ..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	# an exit 0 that main did not reach the end for is an error (review 11, I3: bash 3.2 and set -u)
	trap conv_exit_guard EXIT
	main "$@"
	conv_done
fi
