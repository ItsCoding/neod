import { HOME_OF, HOME_USABLE } from "../remote-paths.js";

/**
 * The one program that writes arm files on a machine: `sync <id>...` makes the arm folder hold exactly these Claude session ids
 * (at most 64), `disarm <id>` removes one. Every id is checked here again (lowercase UUID, the characters spelled out because a
 * range like `a-f` also matches capitals in some locales), before anything is made or removed, so no argument can name a path.
 * The folders are 700 under umask 077. The state folder is the one under the passwd home, as the hook looks there (a home
 * that is missing, not a folder or not the user's is never made: exit 3). Exit 2: bad arguments.
 *
 * An arm file only spares the hook a round trip: neo's own record decides, so a planted file does nothing.
 */
export const ARM_SCRIPT = String.raw`op=$1; shift
umask 077
${HOME_OF}
${HOME_USABLE} || exit 3
b="$h/.local/state/neo/claude"
d="$b/approve/arm"
ok() {
	case $1 in ''|*[!0123456789abcdef-]*) exit 2;; esac
	case $1 in ????????-????-????-????-????????????) ;; *) exit 2;; esac
}
case $op in
disarm) [ $# -eq 1 ] || exit 2; ok "$1" ;;
sync) [ $# -le 64 ] || exit 2; for s in "$@"; do ok "$s"; done ;;
*) exit 2 ;;
esac
mkdir -p "$d" && chmod 700 "$h/.local/state/neo" "$b" "$b/approve" "$d" || exit 3
case $op in
disarm) rm -f -- "$d/$1" ;;
sync)
	for f in "$d"/*; do
		[ -e "$f" ] || continue
		n=$(basename -- "$f"); keep=0
		for s in "$@"; do [ "$s" = "$n" ] && keep=1; done
		[ $keep -eq 1 ] || rm -f -- "$f"
	done
	for s in "$@"; do : > "$d/$s"; done ;;
esac
`;
