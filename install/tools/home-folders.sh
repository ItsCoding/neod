#!/usr/bin/env bash
# Makes the login user's own folders in the home folder. Run AS THE LOGIN USER (stage 73 feeds it to `runuser -u <user> -- bash -s`),
# never as root: what it makes belongs to that user, and root never writes in a user's home.
#   bash home-folders.sh <home folder>
# Makes, only when they are missing: Documents, Downloads, Pictures (the umask of the installer that fed this script), and ~/.neo with deploy, logs and uploads
# (mode 0700). It never touches what is there: not an existing folder, not a file, not a link (a link named Pictures stays as it is,
# also when it points nowhere). Nothing is renamed, moved or removed. Prints one line per folder it made.
set -u

home="${1:-}"
case "$home" in
/*) ;;
*)
	echo "home-folders: needs the absolute path of the home folder" >&2
	exit 2
	;;
esac
if [ -L "$home" ] || [ ! -d "$home" ] || [ ! -O "$home" ]; then
	echo "home-folders: $home is not a plain folder of this user; nothing was made" >&2
	exit 0
fi

# make <path> [mode]: a folder, only when nothing of that name is there (a link counts as there). mkdir without -p: it never
# makes a parent and never goes through a link; it fails when the name is taken in the meantime.
make() {
	if [ -e "$1" ] || [ -L "$1" ]; then
		return 0
	fi
	if [ -n "${2:-}" ]; then
		mkdir -m "$2" -- "$1" 2>/dev/null || {
			echo "home-folders: could not make $1" >&2
			return 0
		}
	else
		mkdir -- "$1" 2>/dev/null || {
			echo "home-folders: could not make $1" >&2
			return 0
		}
	fi
	echo "made $1"
}

for name in Documents Downloads Pictures; do
	make "$home/$name"
done

# ~/.neo is neod's own place in the home folder. A link or a folder of somebody else's is not entered.
make "$home/.neo" 0700
if [ -d "$home/.neo" ] && [ ! -L "$home/.neo" ] && [ -O "$home/.neo" ]; then
	for name in deploy logs uploads; do
		make "$home/.neo/$name" 0700
	done
else
	echo "home-folders: $home/.neo is not a plain folder of this user; its folders were not made" >&2
fi
exit 0
