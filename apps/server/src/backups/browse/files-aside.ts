// What a restore of single files in place does before restic writes anything: every picked file or folder that exists now is moved
// into a hidden folder of the same place (`<root>/.neo-before-restore-<stamp>/<the same path>`), so the old version is kept and the
// restore never overwrites in place. restic's container binds the folder or volume once (at `/v`), so each move is a `rename(2)`
// inside one file system: instant, no space needed, and never a copy and delete across a mount.

/** The hidden folder inside the root that keeps what was replaced; `<prefix><stamp>`. The same name the whole-folder restores use. */
export const FILES_ASIDE_PREFIX = ".neo-before-restore-";

/**
 * `sh -c FILES_ASIDE_SCRIPT sh <stamp> <rel>...` with the root bound at `/v`. Only the stamp (digits and a dash) and the validated
 * relative paths (no leading slash, no `.` or `..` part, no control character, checked by the server and again by the job) are
 * arguments; nothing is interpolated. For each path it first refuses (exit 3, the last line says why) when
 *  - a folder on the way is a link or not a folder (a link in the live data could lead anywhere in this container),
 *  - the path is or holds a mount point of another file system (`mv` would copy and delete across it; read from the container's
 *    own mount table, since Docker binds recursively),
 *  - the path lies inside the hidden folder itself.
 * Then it moves each existing path aside. A path that is not there is skipped (nothing to keep). When a move fails everything moved
 * so far is put back and the script stops with 5 (4: the hidden folder could not be made). The tests run the script itself with
 * `NEO_ROOT` (a directory that holds `v/`) and `NEO_MOUNTINFO` (a mount table).
 */
export const FILES_ASIDE_SCRIPT = `
set -u
R="\${NEO_ROOT:-}"
MI="\${NEO_MOUNTINFO:-/proc/self/mountinfo}"
stamp="$1"; shift
v="$R/v"
a="$v/${FILES_ASIDE_PREFIX}$stamp"
moved="$(mktemp)" || exit 4
check() {
	rel="$1"; cur="$v"; rest="$rel"
	case "$rel" in
		${FILES_ASIDE_PREFIX}*|*/${FILES_ASIDE_PREFIX}*) echo "$rel lies in a folder that holds replaced files"; return 3;;
	esac
	while :; do
		case "$rest" in
			*/*)
				part="\${rest%%/*}"; rest="\${rest#*/}"; cur="$cur/$part"
				if [ -L "$cur" ]; then echo "$rel passes through the link $part"; return 3; fi
				if [ -e "$cur" ] && [ ! -d "$cur" ]; then echo "$rel passes through $part, which is not a folder"; return 3; fi;;
			*) break;;
		esac
	done
	e="$(printf '%s' "/v/$rel" | sed -e 's/\\\\/\\\\134/g' -e 's/ /\\\\040/g')"
	while read -r _ _ _ _ mp _; do
		case "$mp" in
			"$e"|"$e"/*) echo "$rel is or holds a mount point, which is another file system"; return 3;;
			/v/?*) case "$e" in "$mp"/*) echo "$rel lies inside a mount point, which is another file system"; return 3;; esac;;
		esac
	done < "$MI"
	return 0
}
undo() {
	while IFS= read -r from && IFS= read -r to; do
		mv -- "$to" "$from" || echo "could not put back $from"
	done < "$moved"
	rm -f "$moved"
	[ -d "$a" ] && find "$a" -depth -type d -exec rmdir {} \\; 2>/dev/null
}
for rel in "$@"; do
	check "$rel" || { rm -f "$moved"; exit 3; }
done
for rel in "$@"; do
	p="$v/$rel"
	[ -e "$p" ] || [ -L "$p" ] || continue
	t="$a/$rel"
	mkdir -p -- "\${t%/*}" || { echo "could not make \${t%/*}"; undo; exit 4; }
	if mv -- "$p" "$t"; then
		printf '%s\\n%s\\n' "$p" "$t" >> "$moved"
	else
		echo "could not move $rel aside"; undo; exit 5
	fi
done
rm -f "$moved"
exit 0
`;
