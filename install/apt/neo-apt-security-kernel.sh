#!/bin/bash
# Debian security kernels for auto-update. Installed by stage 69 to /usr/share/neo/apt/ (root, 0755) and run as root by
# neo-apt-check.service (`check`) and by neo-apt-upgrade-list.sh (`install`). A new Debian kernel is a NEW package, which the
# upgrade of a list refuses; this is the one case where a new package is installed. It takes no package name from anybody:
# what may be new is read from apt's own data at that moment.
#
#   check    changes nothing. For every Debian security kernel that waits it prints
#              neo-kernel-waiting: <meta> <from> <to> <image>
#            and, when it cannot be installed, also
#              neo-kernel-held: <meta> <one sentence for the owner>
#   install  installs each one that can be and prints `neo-kernel-installed: <meta> <to> <image>`, and the same
#            `neo-kernel-held:` line for the others.
#
# What may be installed, all of it required:
#   - an installed kernel meta package of Debian, linux-image-[cloud-|rt-]<architecture of the host>[-16k];
#   - its candidate comes from Debian only (o=Debian), with at least one source l=Debian-Security, n=<codename>-security;
#   - it needs exactly one kernel image of its flavour, at one exact version (= V). The image, and what the image needs at an
#     exact version from the same source package, pass the same test and are of the host's architecture;
#   - apt's simulation of `install <meta>=<candidate>` shows those packages at those versions and nothing else.
# After the install, a kernel without its initramfs (a hook that skips silently) is a failure: no reboot may follow.
# Any other kernel (not from the security archive) stays manual and is never installed here; `check` names a newer one of
# Debian's main archive as `neo-kernel-manual: <meta> <from> <to>`, with ` security` after it when the security archive has a
# version newer than the installed one underneath. Nothing is removed (--no-remove), no option here touches
# how apt checks signatures, and the older kernels stay installed.
#
# NEO_APT_GET, NEO_APT_CACHE, NEO_DPKG, NEO_DPKG_QUERY, NEO_DF, NEO_ROOT and NEO_KERNEL are for tests; no unit sets them.

set -euo pipefail
export LC_ALL=C

MODE=${1:-}
APT_GET=${NEO_APT_GET:-/usr/bin/apt-get}
APT_CACHE=${NEO_APT_CACHE:-/usr/bin/apt-cache}
DPKG=${NEO_DPKG:-/usr/bin/dpkg}
DPKG_QUERY=${NEO_DPKG_QUERY:-/usr/bin/dpkg-query}
DF=${NEO_DF:-/usr/bin/df}
ROOT=${NEO_ROOT:-}
RUNNING=${NEO_KERNEL:-$(uname -r)}

# The smallest room /boot needs for one more kernel, and what /usr needs beside the packages themselves (the download, the
# initramfs being built), in KB.
MIN_BOOT_KB=153600
MIN_ESP_KB=102400
SPARE_USR_KB=307200

case "$MODE" in
check | install) ;;
*)
	echo "neo-refused: the kernel script takes check or install"
	exit 3
	;;
esac

options=(
	-q --no-remove --no-install-recommends --only-upgrade
	-o DPkg::Lock::Timeout=300 -o APT::Color=0
	-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold
)

ARCH=$("$DPKG" --print-architecture)
CODENAME=""
if [ -f "$ROOT/etc/os-release" ]; then
	CODENAME=$(awk -F= '$1 == "VERSION_CODENAME" { gsub(/"/, "", $2); print $2; exit }' "$ROOT/etc/os-release")
fi
# Without a codename no source can be told to be this release's: no kernel.
[[ $CODENAME =~ ^[a-z]+$ ]] || exit 0

# Every package called linux-image-*: name, want, flag, state, version, architecture.
# shellcheck disable=SC2016  # the ${...} are dpkg-query's, not the shell's
listing=$("$DPKG_QUERY" -W -f='${Package} ${Status} ${Version} ${Architecture}\n' 'linux-image-*' 2>/dev/null) || listing=""
releases=$("$APT_CACHE" policy)

# $1 = package, $2 = version, $3 = a label, then suite names: whether apt offers that version from Debian only, with a source
# of that label and of one of those suites among them.
from_debian() {
	local policy sources source rel suite label=$3 found=1
	policy=$("$APT_CACHE" policy "$1") || return 1
	sources=$(awk -v want="$2" '
		$0 == "  Version table:" { table = 1; next }
		!table { next }
		/^       / { if (on){ sub(/^ +-?[0-9]+ /, ""); print } next }
		{ on = (($1 == "***" ? $2 : $1) == want) }
	' <<<"$policy")
	[ -n "$sources" ] || return 1
	shift 3
	while IFS= read -r source; do
		[ "$source" != /var/lib/dpkg/status ] || continue
		rel=$(awk -v want="$source" '
			/^ *-?[0-9]+ / { key = $0; sub(/^ *-?[0-9]+ /, "", key); next }
			/^     release / && key == want { sub(/^     release /, ""); print; exit }
		' <<<"$releases")
		case ",$rel," in
		*,o=Debian,*) ;;
		*) return 1 ;;
		esac
		case ",$rel," in
		*",l=$label,"*)
			for suite; do
				case ",$rel," in
				*",n=$suite,"*) found=0 ;;
				esac
			done
			;;
		esac
	done <<<"$sources"
	return "$found"
}

# $1 = package, $2 = version: offered from Debian only, the security archive among its sources.
debian_security() {
	from_debian "$1" "$2" Debian-Security "$CODENAME-security"
}

# $1 = meta package, $2 = its installed version: the security archive has a newer one, under the candidate. The installed
# kernel still lacks those fixes.
fixes_waiting() {
	local version
	while read -r version; do
		"$DPKG" --compare-versions "$version" gt "$2" && debian_security "$1" "$version" && return 0
	done < <("$APT_CACHE" policy "$1" | awk '
		$0 == "  Version table:" { table = 1; next }
		table && !/^       / { print ($1 == "***" ? $2 : $1) }
	')
	return 1
}

# $1 = a field, $2 = the text of `apt-cache show`: the field of its first stanza.
field() {
	awk -v name="$1:" '$0 == "" { exit } $1 == name { sub(/^[^:]*: */, ""); print; exit }' <<<"$2"
}

# The source package of a stanza ($1) of the package $2.
source_of() {
	local source
	source=$(field Source "$1")
	source=${source%% *}
	printf '%s' "${source:-$2}"
}

# The dependencies of a stanza that name one exact version, without alternatives: one "name version" per line.
exact_deps() {
	{
		field Pre-Depends "$1"
		field Depends "$1"
	} | tr ',' '\n' | sed -n 's/^ *\([a-z0-9][a-z0-9+.-]*\)\(:[a-z0-9]*\)\{0,1\} (= \([A-Za-z0-9.+~:-]*\)) *$/\1 \3/p'
}

# Sets image, image_version from the meta package's stanza ($1) and its flavour ($2): exactly one kernel image of it.
image_of() {
	local re name version count=0
	re="^linux-image-[0-9]+\.[0-9]+(\.[0-9]+)?([+~][a-z0-9.+~]+)?(-[0-9]+)?-$2\$"
	image=""
	image_version=""
	while read -r name version; do
		[[ $name =~ $re ]] || continue
		image=$name
		image_version=$version
		count=$((count + 1))
	done <<<"$(exact_deps "$1")"
	[ "$count" -eq 1 ]
}

# Sets allowed ("name version" lines: the image and what it needs exactly from its own source) and size_kb.
allowed=""
size_kb=0
collect_allowed() {
	local queue name version stanza source="" dep dep_version dep_stanza size steps=0
	allowed=""
	size_kb=0
	queue="$image $image_version"
	while [ -n "$queue" ]; do
		read -r name version <<<"$queue"
		queue=$(sed 1d <<<"$queue")
		case $'\n'"$allowed" in
		*$'\n'"$name $version"$'\n'*) continue ;;
		esac
		steps=$((steps + 1))
		[ "$steps" -le 20 ] || return 1
		stanza=$("$APT_CACHE" show "$name=$version") || return 1
		[ "$(field Architecture "$stanza")" = "$ARCH" ] || [ "$(field Architecture "$stanza")" = all ] || return 1
		debian_security "$name" "$version" || return 1
		[ -n "$source" ] || source=$(source_of "$stanza" "$name")
		allowed="$allowed$name $version"$'\n'
		size=$(field Installed-Size "$stanza")
		[[ $size =~ ^[0-9]+$ ]] || size=0
		size_kb=$((size_kb + size))
		while read -r dep dep_version; do
			[ -n "$dep" ] || continue
			dep_stanza=$("$APT_CACHE" show "$dep=$dep_version") || continue
			[ "$(source_of "$dep_stanza" "$dep")" = "$source" ] || continue
			queue="${queue:+$queue$'\n'}$dep $dep_version"
		done <<<"$(exact_deps "$stanza")"
	done
}

# $1 = a package name: whether dpkg has it on hold.
on_hold() {
	case $'\n'"$listing" in
	*$'\n'"$1 hold "*) return 0 ;;
	esac
	return 1
}

# $1 = a package name: the version that is installed, empty when it is not.
installed_version() {
	awk -v name="$1" '$1 == name && $4 == "installed" { print $5; exit }' <<<"$listing"
}

free_kb() {
	"$DF" -Pk "$1" | awk 'NR == 2 { print $4 }'
}

# The packages dpkg has not finished (a power cut, a failed maintainer script), one per line. Not `dpkg --audit`, which also
# names packages that only lack a checksum file.
unfinished_packages() {
	# shellcheck disable=SC2016  # the ${...} are dpkg-query's, not the shell's
	"$DPKG_QUERY" -W -f='${db:Status-Status} ${db:Status-Eflag} ${Package}\n' |
		awk '$1 ~ /^(half-installed|unpacked|half-configured|triggers-awaited|triggers-pending)$/ || $2 == "reinstreq" { print $NF }'
}

# The reason why the meta package $1 (candidate $2) cannot be installed now, on stdout; nothing when it can.
reason_against() {
	local meta=$1 candidate=$2 name version dir modules="" file total=0 need free have other=0 kernel sim line rest pkg ver seen=$'\n'

	while read -r name version; do
		[ -n "$name" ] || continue
		if on_hold "$name"; then
			echo "$name is on hold (apt-mark hold), so the new kernel is not installed."
			return 0
		fi
	done <<<"$meta $candidate"$'\n'"$allowed"
	if [ -n "$(unfinished_packages)" ]; then
		echo "An earlier installation did not finish, or another one is running right now. If this stays, run sudo dpkg --configure -a on this computer; after that the kernel can be installed."
		return 0
	fi
	for dir in "$ROOT"/var/lib/dkms/*/; do
		[ -d "$dir" ] || continue
		dir=${dir%/}
		name=${dir##*/}
		[[ $name =~ ^[A-Za-z0-9][A-Za-z0-9.+_-]{0,40}$ ]] || name=module
		modules="${modules:+$modules, }$name"
	done
	if [ -n "$modules" ]; then
		echo "This computer builds kernel modules of its own (dkms: ${modules:0:150}). Install the kernel by hand with sudo apt upgrade, so they are built for it."
		return 0
	fi

	if ! sim=$("$APT_GET" -s "${options[@]}" install "$meta=$candidate" </dev/null); then
		echo "apt could not work out what installing the new kernel would take. Look at it with sudo apt upgrade."
		return 0
	fi
	while IFS= read -r line; do
		case "$line" in
		"Remv "*)
			echo "Installing the new kernel would remove a package, which neod never does. Look at it with sudo apt upgrade."
			return 0
			;;
		"Inst "*)
			rest=${line#Inst }
			pkg=${rest%% *}
			ver=${rest#*\(}
			ver=${ver%% *}
			case $'\n'"$meta $candidate"$'\n'"$allowed" in
			*$'\n'"$pkg $ver"$'\n'*) seen="$seen$pkg"$'\n' ;;
			*)
				[[ $pkg =~ ^[a-z0-9][a-z0-9+.:-]{0,119}$ ]] || pkg="another package"
				echo "Installing the new kernel would also install or change $pkg, which is more than the kernel. Install it by hand with sudo apt upgrade."
				return 0
				;;
			esac
			;;
		esac
	done <<<"$sim"
	case "$seen" in
	*$'\n'"$meta"$'\n'*) ;;
	*)
		echo "apt does not upgrade $meta by itself. Look at it with sudo apt upgrade."
		return 0
		;;
	esac

	# An image package that is installed already is overwritten in place: another kernel has to be there to start from.
	have=$(installed_version "$image")
	if [ -n "$have" ] && [ "$have" != "$image_version" ]; then
		kernel=${image#linux-image-}
		for file in "$ROOT"/boot/vmlinuz-*; do
			[ -f "$file" ] && [ "${file##*/}" != "vmlinuz-$kernel" ] && other=1
		done
		if [ "$other" -eq 0 ]; then
			echo "This update overwrites the only installed kernel, so there would be none to start from if it failed. Install it by hand with sudo apt upgrade."
			return 0
		fi
	fi

	# Room for one more kernel like the running one, twice over (the initramfs is written beside the old files).
	for name in vmlinuz initrd.img System.map config; do
		file="$ROOT/boot/$name-$RUNNING"
		if [ -f "$file" ]; then total=$((total + $(wc -c <"$file") / 1024)); fi
	done
	need=$((total * 2))
	[ "$need" -ge "$MIN_BOOT_KB" ] || need=$MIN_BOOT_KB
	free=$(free_kb "$ROOT/boot")
	if ! [[ $free =~ ^[0-9]+$ ]] || [ "$free" -lt "$need" ]; then
		echo "/boot has $((${free:-0} / 1024)) MB free and the new kernel needs about $((need / 1024)) MB. Make room first (sudo apt autoremove removes old kernels)."
		return 0
	fi
	# systemd-boot copies kernel and initramfs to the EFI partition, where its entries live; grub does not.
	for dir in "$ROOT/efi" "$ROOT/boot/efi"; do
		[ -d "$dir/loader/entries" ] || continue
		need=$total
		[ "$need" -ge "$MIN_ESP_KB" ] || need=$MIN_ESP_KB
		free=$(free_kb "$dir")
		if ! [[ $free =~ ^[0-9]+$ ]] || [ "$free" -lt "$need" ]; then
			echo "The EFI partition has $((${free:-0} / 1024)) MB free and the new kernel needs about $((need / 1024)) MB. Make room first (sudo apt autoremove removes old kernels)."
			return 0
		fi
	done
	need=$((size_kb + SPARE_USR_KB))
	free=$(free_kb "$ROOT/usr")
	if ! [[ $free =~ ^[0-9]+$ ]] || [ "$free" -lt "$need" ]; then
		echo "The system disk has $((${free:-0} / 1024)) MB free and the new kernel needs about $((need / 1024)) MB. Make room first."
		return 0
	fi
	return 0
}

meta_re="^linux-image-(cloud-|rt-)?$ARCH(-16k)?\$"
failed=0
while read -r meta _want _flag state version arch; do
	[[ $meta =~ $meta_re ]] || continue
	[ "$state" != config-files ] && [ "$state" != not-installed ] || continue
	[ "$arch" = "$ARCH" ] || continue

	policy=$("$APT_CACHE" policy "$meta") || continue
	candidate=$(awk '$1 == "Candidate:" { print $2; exit }' <<<"$policy")
	[ -n "$candidate" ] && [ "$candidate" != "(none)" ] || continue

	unfinished=0
	if [ "$candidate" = "$version" ]; then
		# Nothing newer. A kernel that was cut off half way (a power cut) is still told: it needs the owner.
		case "$(unfinished_packages)" in
		*linux-image-*) unfinished=1 ;;
		*) continue ;;
		esac
	else
		"$DPKG" --compare-versions "$candidate" gt "$version" || continue
	fi
	# A kernel that is not from Debian-Security stays manual. A newer one of Debian's main archive (a point release) is named,
	# so that the owner knows of it; one on hold is not, the owner decided that.
	if ! debian_security "$meta" "$candidate"; then
		if [ "$MODE" = check ] && [ "$candidate" != "$version" ] && ! on_hold "$meta" &&
			from_debian "$meta" "$candidate" Debian "$CODENAME" "$CODENAME-updates"; then
			mark=""
			if fixes_waiting "$meta" "$version"; then mark=" security"; fi
			echo "neo-kernel-manual: $meta $version $candidate$mark"
		fi
		continue
	fi

	stanza=$("$APT_CACHE" show "$meta=$candidate") || stanza=""
	if ! image_of "$stanza" "${meta#linux-image-}" || ! collect_allowed; then
		# A held reason is shown with a waiting kernel only. The image is not known here: the meta package stands for it.
		if [ "$MODE" = check ]; then
			echo "neo-kernel-waiting: $meta $version $candidate $meta"
		fi
		echo "neo-kernel-held: $meta apt does not show the new kernel package as one of Debian-Security, so nothing new is installed. Look at it with sudo apt upgrade."
		continue
	fi

	if [ "$MODE" = check ]; then
		echo "neo-kernel-waiting: $meta $version $candidate $image"
	fi
	if [ "$unfinished" -eq 1 ]; then
		reason="An earlier installation did not finish, or another one is running right now. If this stays, run sudo dpkg --configure -a on this computer. An older kernel is still there."
	else
		reason=$(reason_against "$meta" "$candidate")
	fi
	if [ -n "$reason" ]; then
		echo "neo-kernel-held: $meta $reason"
		continue
	fi
	[ "$MODE" = install ] || continue

	status=0
	"$APT_GET" -y "${options[@]}" install "$meta=$candidate" </dev/null || status=$?
	if [ "$status" -ne 0 ]; then
		# Short: a run's summary keeps the first 140 characters. dpkg's command is named only when dpkg has something to finish.
		if [ -n "$(unfinished_packages)" ]; then
			echo "neo-refused: the new kernel was not installed. An older kernel is still there. Run sudo dpkg --configure -a"
		else
			echo "neo-refused: the new kernel was not installed; an older kernel is still there. The next run tries again."
		fi
		failed=$status
		break
	fi
	release=${image#linux-image-}
	if [ -s "$ROOT/boot/initrd.img-$RUNNING" ] &&
		{ [ ! -s "$ROOT/boot/vmlinuz-$release" ] || [ ! -s "$ROOT/boot/initrd.img-$release" ]; }; then
		# dpkg-reconfigure runs the kernel's hooks again, which build the initramfs with initramfs-tools or dracut alike
		echo "neo-refused: the new kernel has no initramfs, do not reboot into it. Run sudo dpkg-reconfigure $image"
		failed=1
		break
	fi
	echo "neo-kernel-installed: $meta $candidate $image"
	# Debian's own flag of a waiting restart, which neod and others read.
	mkdir -p "$ROOT/run"
	touch "$ROOT/run/reboot-required"
	grep -qxF "$image" "$ROOT/run/reboot-required.pkgs" 2>/dev/null || echo "$image" >>"$ROOT/run/reboot-required.pkgs"
done <<<"$listing"

exit "$failed"
