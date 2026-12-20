# shellcheck shell=bash disable=SC2034,SC2317
# The stand-ins for the state lock stage tests (state-lock-stage.test.ts): sourced first, then the stage under test runs against
# a fake root in $NEO_TEST_ROOT. Every mutating systemctl call is appended to $ROOT/calls.log; queries are answered from files.
set -euo pipefail
HERE="$NEO_TEST_INSTALL"
# shellcheck source=/dev/null
. "$HERE/lib.sh"
ROOT="$NEO_TEST_ROOT"
export NEO_STATE_LOCK_ROOT="$ROOT"
NEO_ENV_FILE="$ROOT/etc/neo/neo.env"
CALLS="$ROOT/calls.log"
touch "$CALLS"
q() { echo "$*" >>"$CALLS"; }
install() {
	local dir=0 args=()
	while [ $# -gt 0 ]; do
		case "$1" in
		-d) dir=1; shift ;;
		-m | -o | -g) shift 2 ;;
		*) args+=("$1"); shift ;;
		esac
	done
	if [ "$dir" = 1 ]; then
		mkdir -p "${args[@]}"
	else
		mkdir -p "$(dirname "${args[1]}")"
		cp "${args[0]}" "${args[1]}"
	fi
}
getent() {
	case "$1" in
	group) [ -e "$ROOT/group-neo-unlock" ] ;;
	passwd) echo "$2:x:1000:1000::$ROOT/home/$2:/bin/bash" ;;
	esac
}
sshd() {
	if [ "${1:-}" = -T ]; then
		# the effective configuration for the address of -C: the fixture can pin it per address (sshd-effective-<addr>) or for all
		# (sshd-effective), else what the stage's drop-in says, else Debian's default
		local addr=127.0.0.1 a lport="" have_c=0
		for a in "$@"; do
			case "$a" in
			user=*,addr=*)
				have_c=1
				addr="${a#*,addr=}"
				addr="${addr%%,*}"
				lport="${a##*lport=}"
				[ -z "${NEO_TEST_SSHD_LOG:-}" ] || echo "$a" >>"$NEO_TEST_SSHD_LOG"
				;;
			esac
		done
		# `sshd -T` without Match criteria: the ports it listens on (fixture: sshd-ports, one number per line)
		if [ "$have_c" = 0 ] && [ -e "$ROOT/sshd-ports" ]; then
			sed 's/^/port /' "$ROOT/sshd-ports"
		fi
		# and its ListenAddress lines (fixture: sshd-listen, one `host:port` or bare address per line)
		if [ "$have_c" = 0 ] && [ -e "$ROOT/sshd-listen" ]; then
			sed 's/^/listenaddress /' "$ROOT/sshd-listen"
		fi
		if [ -n "$lport" ] && [ -e "$ROOT/sshd-effective-lport-$lport" ]; then
			cat "$ROOT/sshd-effective-lport-$lport"
		elif [ -e "$ROOT/sshd-effective-$addr" ]; then
			cat "$ROOT/sshd-effective-$addr"
		elif [ -e "$ROOT/sshd-effective" ]; then
			cat "$ROOT/sshd-effective"
		elif [ -e "$ROOT$NEO_SSHD_DROPIN" ]; then
			sed 's/^AuthorizedKeysFile/authorizedkeysfile/' "$ROOT$NEO_SSHD_DROPIN"
			echo "pubkeyauthentication yes"
		else
			echo "authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2"
			echo "pubkeyauthentication yes"
		fi
		return 0
	fi
	q "sshd $*"
	[ ! -e "$ROOT/sshd-fails" ]
}
tailscale() {
	# `tailscale ip -4`: the fixture pins the address (tailscale-ip); without the file the host has no Tailscale
	[ -e "$ROOT/tailscale-ip" ] || return 1
	cat "$ROOT/tailscale-ip"
}
groupadd() { q "groupadd $*"; : >"$ROOT/group-neo-unlock"; }
id() {
	# `id -nG user` (the login user): the fixture can pin the groups (groups-nuc); `id -nG neo` is neo-groups
	local last="${*: -1}"
	if [ "$last" = user ]; then
		cat "$ROOT/groups-nuc" 2>/dev/null || echo user
	else
		cat "$ROOT/neo-groups"
	fi
}
usermod() { q "usermod $*"; echo "neo neo-unlock" >"$ROOT/neo-groups"; }
last_arg() {
	local a
	for a in "$@"; do :; done
	printf '%s' "$a"
}
# The units that pull $1 in on the fake host: what the fixture pins (reverse-deps/<unit>), the static Wants=/Requires= of the
# host's unit texts (unit-wants: "<dependent> <unit>" lines), the [Install] WantedBy= targets of a unit while it is enabled
# (wanted-by/<unit>; `systemctl disable` takes them away), and the .wants links of /etc/systemd/system (`add-wants`).
dependents_of() {
	local u="$1" link
	cat "$ROOT/reverse-deps/$u" 2>/dev/null || true
	if [ -e "$ROOT/unit-wants" ]; then awk -v u="$u" '$2 == u { print $1 }' "$ROOT/unit-wants"; fi
	if [ -e "$ROOT/enabled/$u" ] && [ -e "$ROOT/wanted-by/$u" ]; then cat "$ROOT/wanted-by/$u"; fi
	for link in "$ROOT$NEO_SYSTEMD_DIR"/*.wants/"$u"; do
		[ -e "$link" ] || continue
		link="${link%/*}"
		link="${link##*/}"
		echo "${link%.wants}"
	done
}
systemctl() {
	case "$1" in
	cat)
		shift
		[ "$1" != -- ] || shift
		grep -qx -- "$1" "$ROOT/existing-units"
		;;
	list-unit-files)
		# a unit file of the fake host: `<unit> <state> <preset>` (rewire.sh's neo_unit_installed)
		if grep -qx -- "$(last_arg "$@")" "$ROOT/existing-units"; then
			# bad-units: a dangling link or a file that does not parse
			if [ -e "$ROOT/bad-units" ] && grep -qx -- "$(last_arg "$@")" "$ROOT/bad-units"; then
				printf '%s bad enabled\n' "$(last_arg "$@")"
			else
				printf '%s enabled enabled\n' "$(last_arg "$@")"
			fi
		fi
		;;
	is-enabled)
		shift
		[ "$1" != -- ] || shift
		# as systemd does: a link in any .wants folder (the one add-wants makes in neo-unlocked.target.wants too) counts as enabled
		if [ -e "$ROOT/enabled/$1" ] || compgen -G "$ROOT$NEO_SYSTEMD_DIR/*.wants/$1" >/dev/null; then
			echo enabled
		else
			echo disabled
			return 1
		fi
		;;
	is-active) [ -e "$ROOT/active/$(last_arg "$@")" ] ;;
	show)
		# `show --value -p PartOf -- <unit>`: the fixture's part-of file holds "<unit> <owner>" lines; nothing else is pinned (no Wants=)
		shift
		props=""
		while [ "$1" != -- ]; do
			[ "$1" != -p ] || props="$props $2"
			shift
		done
		case " $props " in *" PartOf "*) awk -v u="$2" '$1 == u { print $2 }' "$ROOT/part-of" 2>/dev/null || true ;; esac
		;;
	get-default) cat "$ROOT/default-target" 2>/dev/null || echo multi-user.target ;;
	list-dependencies)
		# `--reverse`: the unit itself, then every unit that pulls it in, targets expanded recursively (as systemctl does without
		# --all). See dependents_of for where the fake host's dependencies come from.
		shift
		while [ "$1" != -- ]; do shift; done
		echo "$2"
		local todo=("$2") seen=" $2 " cur dep
		while [ "${#todo[@]}" -gt 0 ]; do
			cur="${todo[0]}"
			todo=("${todo[@]:1}")
			while read -r dep; do
				[ -n "$dep" ] || continue
				case "$seen" in *" $dep "*) continue ;; esac
				seen="$seen$dep "
				echo "$dep"
				case "$dep" in *.target) todo+=("$dep") ;; esac
			done < <(dependents_of "$cur")
		done
		;;
	*)
		q "systemctl $*"
		case "$1" in
		set-default) echo "$2" >"$ROOT/default-target" ;;
		enable)
			shift
			[ "$1" != --quiet ] || shift
			mkdir -p "$ROOT/enabled"
			# `enable` makes the [Install] link too (WantedBy=multi-user.target)
			mkdir -p "$ROOT$NEO_SYSTEMD_DIR/multi-user.target.wants"
			for u in "$@"; do
				: >"$ROOT/enabled/$u"
				: >"$ROOT$NEO_SYSTEMD_DIR/multi-user.target.wants/$u"
			done
			;;
		disable)
			shift
			[ "$1" != -- ] || shift
			# as systemd does: every link to the unit in the .wants folders goes, neo-unlocked.target.wants too
			rm -f "$ROOT/enabled/$1" "$ROOT$NEO_SYSTEMD_DIR"/*.wants/"$1"
			;;
		add-wants)
			mkdir -p "$ROOT$NEO_SYSTEMD_DIR/$2.wants"
			: >"$ROOT$NEO_SYSTEMD_DIR/$2.wants/$3"
			;;
		start)
			mkdir -p "$ROOT/active"
			: >"$ROOT/active/$2"
			;;
		esac
		;;
	esac
}
