#!/usr/bin/env bash
# Tidies ~/.neo. Run AS THE LOGIN USER (install.sh feeds it to `runuser -u <user> -- bash -s`), never as root.
#   bash home-tidy.sh <home folder> <folder this install runs from>
# 1. ~/.neo/deploy: when this install runs from a folder below it (a deploy by hand), the newest 3 entries are kept (the one this
#    install runs from always counts as one of them, whatever its date) and the others are removed. Only entries named neo-<plain
#    characters> that this user owns are looked at; a link is never followed, never removed through, and never counted.
#    When the install runs from somewhere else, nothing in deploy is touched.
# 2. ~/.neo/logs: plain files older than 30 days that this user owns are removed. A link is never followed.
# Nothing else in the home folder is touched. Prints one line per thing removed.
set -u

KEEP_DEPLOYS=3
KEEP_LOG_MINUTES=$((30 * 24 * 60))

home="${1:-}"
release="${2:-}"
case "$home" in /*) ;; *)
	echo "home-tidy: needs the absolute path of the home folder" >&2
	exit 2
	;;
esac
neo="$home/.neo"
# ~/.neo and the folders below it must be plain folders of this user: through a link nothing is read or removed.
plain_dir() {
	[ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ]
}
plain_dir "$home" && plain_dir "$neo" || exit 0

# ---- deploy ----
deploy="$neo/deploy"
if plain_dir "$deploy"; then
	current=""
	# Both paths are made physical (links resolved), so a release started through a link (~/.neo/deploy/latest -> neo-x) or a home
	# folder behind a link is still recognised as the one in use.
	deploy_real="$(cd -P -- "$deploy" 2>/dev/null && pwd -P)" || deploy_real=""
	release_real=""
	[ -z "$release" ] || release_real="$(cd -P -- "$release" 2>/dev/null && pwd -P)" || release_real=""
	case "$release_real" in
	"$deploy_real"/*)
		if [ -n "$deploy_real" ]; then
			below="${release_real#"$deploy_real"/}"
			current="${below%%/*}"
		fi
		;;
	esac
	if [ -n "$current" ]; then
		kept=1 # the one in use
		# ls -t: newest first. Each name is checked on its own before anything is removed.
		while IFS= read -r name; do
			case "$name" in
			neo-*) ;;
			*) continue ;;
			esac
			case "$name" in *[!A-Za-z0-9._+-]*) continue ;; esac
			[ "$name" != "$current" ] || continue
			path="$deploy/$name"
			[ ! -L "$path" ] && [ -O "$path" ] || continue
			[ -d "$path" ] || [ -f "$path" ] || continue
			if [ "$kept" -lt "$KEEP_DEPLOYS" ]; then
				kept=$((kept + 1))
				continue
			fi
			if rm -rf -- "$path" 2>/dev/null; then
				echo "removed $path"
			else
				echo "home-tidy: could not remove all of $path" >&2
			fi
		done < <(ls -1t -- "$deploy" 2>/dev/null)
	fi
fi

# ---- logs ----
logs="$neo/logs"
if plain_dir "$logs"; then
	# find does not follow links (-P is the default, spelled out): a link is not a plain file and is not matched.
	# -print after -exec: only what rm really removed is said.
	# -xdev: it stays on the file system of ~/.neo/logs.
	find -P "$logs" -xdev -type f -user "$(id -u)" -mmin "+$KEEP_LOG_MINUTES" -exec rm -f -- {} \; -exec printf 'removed %s\n' {} \; 2>/dev/null </dev/null
fi
exit 0
