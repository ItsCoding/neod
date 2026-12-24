#!/bin/bash
# Upgrade a list of packages and nothing else. Installed by stage 69 to /usr/share/neo/apt/ (root, 0755) and run as root by
# neo-apt-upgrade-list.service with one fixed argument: the list file the helper wrote (op apt.upgrade.list). The helper has
# already checked the names against the last check; this script checks them again, because it is the one that runs as root.
#
#   1. every line of the list is a package name (the same rule as the helper's), no duplicates, 1 to 2000 lines;
#   2. `apt-get -s install --only-upgrade` shows what would happen. The run is refused (exit 3, one `neo-refused:` line) when
#      the simulation shows a removal (Remv) or something that is not a package name, and when the packages that stay after
#      the shrink below are not clean (an Inst of a package outside the list, a package that is not installed now, a removal);
#   3. an Inst of a package that is not in the list, or of a package that is not installed now (an Inst without the old
#      version in brackets, a new kernel image after an ABI bump for example), does not refuse the whole run: it means a
#      package of the list needs the exact new version of a package outside it, as the packages of one source package often do
#      (libpam-systemd needs systemd (= version)), or needs a new package. The packages that need it are held back and the
#      rest is installed (see "Held back" below). A new package is never installed;
#   4. then the same command runs for real (-y instead of -s) with the packages that stayed.
#
# The one new package that is ever installed is a Debian security kernel: when the first line of the list file is
# `+security-kernel`, neo-apt-security-kernel.sh runs after the list (and alone when the list has no name).
#
# Held back: when the simulation of the whole list shows a package outside it or a new package, every package of the list is
# simulated alone.
# The ones that need something outside the list (or a removal, a new package, or whose simulation fails) are dropped; so are
# the ones that need a package that was dropped, until nothing changes. What stays is simulated together once more and must
# be clean. The script only ever installs fewer packages than the list, never other ones. Each dropped package gets one line,
# at the start and again at the end of the output (the end is what the log keeps when it is long):
#   neo-held-back: <package> needs <name>[,<name>...]     (packages outside the list, or dropped ones)
#   neo-held-back: <package> because <short text>
# When nothing is left the script prints `neo-nothing-installed` and exits 0 without a real run.
#
# Gap between the simulation and the real run: the package lists could be refreshed by apt-daily in between, and then the real
# `apt-get -y install` could do what the simulation did not show. `--no-remove` stays in force for the real run, so nothing is
# removed. `--only-upgrade` applies to the packages NAMED on the command line: it does not keep a new dependency, that a newer
# version of one of them pulls in after such a refresh, from being installed. The simulation is what refuses a new package;
# the gap is not closed by the real run, and nothing here claims it is.
#
# `--no-remove` and `--no-install-recommends` keep it from adding or removing anything on its own; the old configuration
# files are kept, as in neo-apt-upgrade.service. NEO_APT_GET names the apt-get to use (tests only: the unit does not set it).

set -euo pipefail
export LC_ALL=C

LIST=${1:-}
APT_GET=${NEO_APT_GET:-/usr/bin/apt-get}
NAME_RE='^[a-z0-9][a-z0-9+.-]{0,119}(:[a-z0-9]{1,16})?$'
MAX_NAMES=2000
# Above this many packages the one-by-one simulation costs too much: the run is refused as before.
MAX_SHRINK=300

refuse() {
	echo "neo-refused: $1"
	exit 3
}

[ -n "$LIST" ] && [ -f "$LIST" ] && [ ! -L "$LIST" ] || refuse "the package list is missing"

names=()
# A newline before, between and after the names: `case` finds a whole name in it without associative arrays.
wanted=$'\n'
# 1 when the first line is `+security-kernel` (never a package name): a waiting security kernel may be installed too.
kernel=0
first=1
while IFS= read -r name || [ -n "$name" ]; do
	if [ "$first" -eq 1 ] && [ "$name" = +security-kernel ]; then
		kernel=1
		first=0
		continue
	fi
	first=0
	[[ $name =~ $NAME_RE ]] || refuse "a line of the package list is not a package name"
	case "$wanted" in
	*$'\n'"$name"$'\n'*) refuse "a package is listed twice" ;;
	esac
	wanted="$wanted$name"$'\n'
	names+=("$name")
done <"$LIST"

# The security kernel, after the list: its own script decides from apt's data what may be new (see there).
kernel_step() {
	[ "$kernel" -eq 1 ] || return 0
	echo "neo-kernel-begin"
	"$(dirname "$0")/neo-apt-security-kernel.sh" install
}

if [ "${#names[@]}" -eq 0 ]; then
	[ "$kernel" -eq 1 ] || refuse "the package list is empty"
	kernel_step
	exit 0
fi
[ "${#names[@]}" -le "$MAX_NAMES" ] || refuse "the package list is too long"

options=(
	-q --no-remove --no-install-recommends --only-upgrade
	-o DPkg::Lock::Timeout=300 -o APT::Color=0
	-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold
)

# Reads a simulation. $1 = its text, $2 = the packages it may upgrade (newline before, between and after).
# Sets sim_problem (empty, remove, notpkg, new or foreign), sim_foreign (the Inst packages outside $2, blank-separated) and
# sim_inst (every Inst package, newline before, between and after). The whole text is read, so the line order of apt does not
# matter: a removal wins over everything, then something that is not a package name, then a new package, then packages
# outside the list.
sim_problem=""
sim_foreign=""
sim_inst=$'\n'
inspect() {
	local text=$1 allowed=$2 line rest pkg after
	local has_remove=0 has_notpkg=0 has_new=0
	sim_problem=""
	sim_foreign=""
	sim_inst=$'\n'
	while IFS= read -r line; do
		case "$line" in
		"Remv "*)
			has_remove=1
			;;
		"Inst "*)
			rest=${line#Inst }
			pkg=${rest%% *}
			if ! [[ $pkg =~ $NAME_RE ]]; then
				has_notpkg=1
				continue
			fi
			after=${rest#"$pkg"}
			after=${after# }
			case "$after" in
			"["*) ;;
			*)
				has_new=1
				continue
				;;
			esac
			sim_inst="$sim_inst$pkg"$'\n'
			case "$allowed" in
			*$'\n'"$pkg"$'\n'*) ;;
			*)
				case " $sim_foreign " in
				*" $pkg "*) ;;
				*) sim_foreign="${sim_foreign:+$sim_foreign }$pkg" ;;
				esac
				;;
			esac
			;;
		esac
	done <<<"$text"
	if [ "$has_remove" -eq 1 ]; then
		sim_problem=remove
	elif [ "$has_notpkg" -eq 1 ]; then
		sim_problem=notpkg
	elif [ "$has_new" -eq 1 ]; then
		sim_problem=new
	elif [ -n "$sim_foreign" ]; then
		sim_problem=foreign
	fi
	return 0
}

refuse_for_problem() {
	case "$sim_problem" in
	remove) refuse "the update would remove a package" ;;
	notpkg) refuse "the simulation names something that is not a package" ;;
	new) refuse "the update would install a new package" ;;
	foreign) refuse "the update would change a package that is not in the list" ;;
	esac
}

simulation=""
if ! simulation=$("$APT_GET" -s "${options[@]}" install "${names[@]}"); then
	printf '%s\n' "$simulation"
	refuse "the simulation failed"
fi
printf '%s\n' "$simulation"
inspect "$simulation" "$wanted"

keep=("${names[@]}")
held_lines=()
if [ "$sim_problem" = foreign ] || [ "$sim_problem" = new ]; then
	[ "${#names[@]}" -le "$MAX_SHRINK" ] || refuse_for_problem
	echo "neod: the list needs packages outside it or new packages; simulating the packages one by one"

	count=${#names[@]}
	alive=()
	deps=()
	reason=()
	i=0
	while [ "$i" -lt "$count" ]; do
		pkg=${names[$i]}
		alive[i]=1
		deps[i]=$'\n'
		reason[i]=""
		if single=$("$APT_GET" -s "${options[@]}" install "$pkg"); then
			inspect "$single" "$wanted"
			case "$sim_problem" in
			"") deps[i]=$sim_inst ;;
			foreign)
				alive[i]=0
				reason[i]="needs ${sim_foreign// /,}"
				;;
			remove)
				alive[i]=0
				reason[i]="because it would remove a package"
				;;
			new)
				alive[i]=0
				reason[i]="because it would install a new package"
				;;
			*)
				alive[i]=0
				reason[i]="because its simulation is not readable"
				;;
			esac
		else
			alive[i]=0
			reason[i]="because its simulation failed"
		fi
		i=$((i + 1))
	done

	# A package that needs one that was dropped is dropped as well, until nothing changes.
	changed=1
	while [ "$changed" -eq 1 ]; do
		changed=0
		i=0
		while [ "$i" -lt "$count" ]; do
			if [ "${alive[$i]}" -eq 1 ]; then
				lost=""
				j=0
				while [ "$j" -lt "$count" ]; do
					if [ "${alive[$j]}" -eq 0 ]; then
						case "${deps[$i]}" in
						*$'\n'"${names[$j]}"$'\n'*) lost="${lost:+$lost,}${names[$j]}" ;;
						esac
					fi
					j=$((j + 1))
				done
				if [ -n "$lost" ]; then
					alive[i]=0
					reason[i]="needs $lost"
					changed=1
				fi
			fi
			i=$((i + 1))
		done
	done

	keep=()
	i=0
	while [ "$i" -lt "$count" ]; do
		if [ "${alive[$i]}" -eq 1 ]; then
			keep+=("${names[$i]}")
		else
			held_lines+=("neo-held-back: ${names[$i]} ${reason[$i]}")
		fi
		i=$((i + 1))
	done
	if [ "${#held_lines[@]}" -gt 0 ]; then printf '%s\n' "${held_lines[@]}"; fi

	if [ "${#keep[@]}" -eq 0 ]; then
		echo "neo-nothing-installed"
		kernel_step
		exit 0
	fi

	# What stays must be clean when it is simulated together.
	keepset=$'\n'
	for pkg in "${keep[@]}"; do keepset="$keepset$pkg"$'\n'; done
	if ! simulation=$("$APT_GET" -s "${options[@]}" install "${keep[@]}"); then
		printf '%s\n' "$simulation"
		refuse "the simulation failed"
	fi
	printf '%s\n' "$simulation"
	inspect "$simulation" "$keepset"
fi
refuse_for_problem

status=0
"$APT_GET" -y "${options[@]}" install "${keep[@]}" || status=$?
if [ "$status" -eq 0 ]; then kernel_step || status=$?; fi
if [ "${#held_lines[@]}" -gt 0 ]; then printf '%s\n' "${held_lines[@]}"; fi
exit "$status"
