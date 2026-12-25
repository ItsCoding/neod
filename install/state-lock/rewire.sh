#!/bin/bash
# Puts the units of units.list behind the unlock: the drop-in 50-neo-state.conf (Requires and After neo-state-binds.service) and, unless
# the line says `ondemand`, out of multi-user.target (`systemctl disable`) and wanted by neo-unlocked.target instead. Safe to repeat: it
# only acts on what differs.
#
# Two callers: state_lock_wire_units of install/lib.sh (the installer, stage 58 and 89: it sources this file and calls the function) and
# the apt hook /etc/apt/apt.conf.d/53neo-state-lock (DPkg::Post-Invoke: it runs the installed copy in /usr/local/lib/neo/state-lock). A
# package upgrade (docker, libvirt, nfs-common) enables its units again in postinst: without the hook they would start from the empty
# root at the next locked boot, or pull neo-state-binds.service in, until the next neo update ran stage 89.
#
# Does nothing without /etc/neo/state-lock.conf. NEO_STATE_LOCK_ROOT is put in front of the absolute paths by tests only.

# neo_unit_installed <unit> [root]: true when the unit has a unit file (on this host, or below <root> with `systemctl --root`, offline). Not
# `systemctl cat`: that also succeeds for a name that has nothing but a <unit>.d folder of drop-ins (a hold-back drop-in of the conversion, or
# our own 50-neo-state.conf left behind by a removed package), and `systemctl add-wants` then fails with "Unit file does not exist" (review 12,
# I-A). list-unit-files lists unit files only. A masked unit and a `bad` one (a dangling link, a file that does not parse: `add-wants` fails on it) count as not installed. The conversion's hold-back (install/tools/state-lock/
# common.sh) asks the same question with <root>.
neo_unit_installed() {
	local state="" args=(list-unit-files --no-legend --full)
	[ -z "${2:-}" ] || args=("--root=$2" "${args[@]}")
	state="$(systemctl "${args[@]}" -- "$1" 2>/dev/null | awk -v u="$1" '$1 == u { s = $2 } END { print s }')" || state=""
	case "$state" in '' | masked | masked-runtime | bad) return 1 ;; esac
	return 0
}

# neo_unit_enabled_for_boot <unit> [units.list]: enabled in a way that starts it at boot. `systemctl is-enabled` also says enabled for the link in
# neo-unlocked.target.wants that this very script makes (any .wants link counts), so that link alone does not count: the unit must be linked
# in another .wants or .requires folder, or have no link of ours (an alias or an [Install] of another kind). E3b bug 10: on Debian 13 every
# run took the units out of neo-unlocked.target and put them back, and verify.sh called the result "still enabled".
# With the units.list given, a link in the .wants or .requires of a unit that the list holds back does not count either: that unit does not start
# at a locked boot, so what it wants does not (nfs-blkmap.service is wanted by nfs-client.target, which is listed: E3b review 14, m1). Without
# the list every other link counts.
neo_unit_enabled_for_boot() {
	local root="${NEO_STATE_LOCK_ROOT:-}" dir="${NEO_SYSTEMD_DIR:-/etc/systemd/system}" vendor="${NEO_SYSTEMD_VENDOR_DIR:-/usr/lib/systemd/system}" list="${2:-}" link owner any=0
	case "$(systemctl is-enabled -- "$1" 2>/dev/null || true)" in
	enabled | enabled-runtime | alias | linked | linked-runtime) ;;
	*) return 1 ;;
	esac
	while IFS= read -r link; do
		[ -n "$link" ] || continue
		any=1
		owner="$(basename "$(dirname "$link")")"
		owner="${owner%.wants}"
		owner="${owner%.requires}"
		[ "$owner" != neo-unlocked.target ] || continue
		if [ -n "$list" ] && awk -v u="$owner" '$1 == u { f = 1 } END { exit !f }' "$list" 2>/dev/null; then continue; fi
		return 0
	done < <(find "$root$dir" "$root$vendor" -mindepth 2 -maxdepth 2 -name "$1" \( -path '*.wants/*' -o -path '*.requires/*' \) 2>/dev/null)
	# no link in /etc/systemd/system or the vendor folder at all: enabled by something else (an alias): systemctl's word stands
	[ "$any" = 0 ]
}

# neo_rewire_units <folder with units.list and dropin.conf>
neo_rewire_units() {
	local lists="$1" root="${NEO_STATE_LOCK_ROOT:-}" systemd_dir="${NEO_SYSTEMD_DIR:-/etc/systemd/system}"
	local unit flag dir changed=0 status=0
	[ -e "$root/etc/neo/state-lock.conf" ] || return 0
	# An `ondemand` unit starts from its socket, but Debian may have it enabled too (libvirt's postinst enables virtlogd.service): wanted by
	# multi-user.target it starts at every locked boot and pulls neo-state-binds.service in, a 90 s wait for the device (E3b bug 6). Taken out FIRST:
	# `systemctl disable` also removes the links of the units in its Also= (virtlogd.socket), which the loop below puts back where they belong.
	while read -r unit flag; do
		[ "${flag:-}" = ondemand ] || continue
		neo_unit_installed "$unit" || continue
		case "$(neo_unit_enabled_for_boot "$unit" "$lists/units.list" && echo yes || echo no)" in
		yes)
			systemctl disable -- "$unit" >/dev/null 2>&1 || printf 'warning: state lock: %s could not be taken out of multi-user.target\n' "$unit" >&2
			changed=1
			;;
		esac
	done <"$lists/units.list"
	while read -r unit flag; do
		case "$unit" in '' | '#'*) continue ;; esac
		if ! neo_unit_installed "$unit"; then
			printf '==> state lock: %s is not installed on this host, skipped\n' "$unit"
			continue
		fi
		dir="$root$systemd_dir/$unit.d"
		if ! cmp -s "$lists/dropin.conf" "$dir/50-neo-state.conf"; then
			install -d -m 0755 -o root -g root "$dir" || status=1
			install -m 0644 -o root -g root "$lists/dropin.conf" "$dir/50-neo-state.conf" || status=1
			changed=1
		fi
		[ "$flag" != ondemand ] || continue
		case "$(neo_unit_enabled_for_boot "$unit" "$lists/units.list" && echo yes || echo no)" in
		yes)
			systemctl disable -- "$unit" >/dev/null 2>&1 || printf 'warning: state lock: %s could not be taken out of multi-user.target\n' "$unit" >&2
			;;
		esac
		if [ ! -e "$root$systemd_dir/neo-unlocked.target.wants/$unit" ]; then
			systemctl add-wants neo-unlocked.target "$unit" || status=1
		fi
	done <"$lists/units.list"
	# neo Drop's public socket is also WantedBy=neo.service, so that a plain `systemctl start neo` starts it again after PartOf=neo.service
	# stopped it with neo. `systemctl disable` above took that link away with the one in sockets.target: put it back (final review M1).
	# neo.service is itself held back and wanted by neo-unlocked.target only, so the link starts nothing while the host is locked.
	if neo_unit_installed neo-drop-public.socket && neo_unit_installed neo.service &&
		[ ! -e "$root$systemd_dir/neo.service.wants/neo-drop-public.socket" ]; then
		systemctl add-wants neo.service neo-drop-public.socket || status=1
	fi
	if neo_unit_installed neo-signin-public.socket && neo_unit_installed neo.service &&
		[ ! -e "$root$systemd_dir/neo.service.wants/neo-signin-public.socket" ]; then
		systemctl add-wants neo.service neo-signin-public.socket || status=1
	fi
	if [ "$changed" -ne 0 ]; then systemctl daemon-reload || status=1; fi
	return "$status"
}

# Run as a program (the apt hook): the lists are next to this file.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	neo_rewire_units "$(dirname "$0")"
fi
