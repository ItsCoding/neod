// What an in-place restore of a host folder does before restic writes anything: it moves the current content of each folder into a
// hidden folder of that folder itself. restic's container binds each folder once, so the move is a `rename(2)` on one file system:
// instant, atomic per entry, needs no space, and can never copy or delete across a mount (a second bind mount for "somewhere else"
// would make `mv` copy and delete, and delete reaches into any file system mounted below).

/** The hidden folder inside a restored folder that keeps what was there; `<prefix><stamp>`. Backups of a folder leave it out. */
export const ASIDE_PREFIX = ".neo-before-restore-";

/** The pattern a backup of a folder adds to its excludes, so what an in-place restore kept aside is not backed up again. */
export const ASIDE_EXCLUDE = `${ASIDE_PREFIX}*`;

/**
 * `sh -c ASIDE_SCRIPT sh <stamp> <path>...`. Only the stamp (digits) and the validated absolute paths are arguments; nothing is
 * interpolated. For each folder (bound at `/host<path>`): refuses when a mount point of another file system lies inside it (read
 * from the container's own mount table; Docker binds recursively), refuses names with control characters, then moves every entry
 * into `<folder>/.neo-before-restore-<stamp>/`. When any step fails everything moved so far is put back and the script stops with a
 * code: 3 refused (the last line says why), 4 the hidden folder could not be made, 5 an entry could not be moved. The tests run the
 * script itself with `NEO_ROOT` (a directory that holds `host/`) and `NEO_MOUNTINFO` (a mount table).
 */
export const ASIDE_SCRIPT = `
set -u
R="\${NEO_ROOT:-}"
MI="\${NEO_MOUNTINFO:-/proc/self/mountinfo}"
stamp="$1"; shift
moved="$(mktemp)" || exit 4
undo() {
	while IFS= read -r from && IFS= read -r to; do
		mv -- "$to" "$from" || echo "could not put back $from"
	done < "$moved"
	for q in "$@"; do rmdir "$R/host$q/${ASIDE_PREFIX}$stamp" 2>/dev/null; done
	rm -f "$moved"
}
for p in "$@"; do
	e="$(printf '%s' "/host$p" | sed -e 's/\\\\/\\\\134/g' -e 's/ /\\\\040/g')"
	while read -r _ _ _ _ mp _; do
		case "$mp" in
			"$e"/*) echo "$p holds the mount point \${mp#/host}, which is another file system"; rm -f "$moved"; exit 3;;
		esac
	done < "$MI"
	d="$R/host$p"
	[ -d "$d" ] || continue
	for e in "$d"/* "$d"/.[!.]* "$d"/..?*; do
		[ -e "$e" ] || [ -L "$e" ] || continue
		case "\${e##*/}" in
			*[[:cntrl:]]*) echo "$p holds a name with control characters"; rm -f "$moved"; exit 3;;
		esac
	done
done
for p in "$@"; do
	d="$R/host$p"
	a="$d/${ASIDE_PREFIX}$stamp"
	[ -d "$d" ] || continue
	mkdir "$a" || { echo "could not make $a"; undo "$@"; exit 4; }
	for e in "$d"/* "$d"/.[!.]* "$d"/..?*; do
		[ -e "$e" ] || [ -L "$e" ] || continue
		n="\${e##*/}"
		case "$n" in ${ASIDE_PREFIX}*) continue;; esac
		if mv -- "$e" "$a/$n"; then
			printf '%s\\n%s\\n' "$e" "$a/$n" >> "$moved"
		else
			echo "could not move $n aside"; undo "$@"; exit 5
		fi
	done
done
rm -f "$moved"
exit 0
`;
