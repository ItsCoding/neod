#!/usr/bin/env bash
# Puts the network back as it was before the bridge. Callers:
#   rollback.sh BACKUP_DIR   the timer unit neo-net-rollback (nobody confirmed in time) and apply.sh (a step failed)
#   rollback.sh --pending    an installer run that finds a change that was never confirmed
#   rollback.sh --boot       neo-net-boot-rollback.service, early at boot, before the network comes up: files only
# Safe to run more than once. It does nothing unless /var/lib/neo-net/pending exists: neo-net-confirm removes that
# marker, and so does a finished rollback. The lock is shared with neo-net-confirm, so one of the two wins cleanly.
set -euo pipefail

state="${NEO_NET_STATE:-/var/lib/neo-net}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mode=dir
case "${1:-}" in
--pending) mode=pending ;;
--boot) mode=boot ;;
esac

[ -d "$state" ] || { echo "neo-net: no bridge change is pending"; exit 0; }
exec 9>"$state/lock"
flock 9

if [ ! -e "$state/pending" ]; then
	echo "neo-net: no bridge change is pending (confirmed, or already rolled back)"
	exit 0
fi
if [ "$mode" = dir ]; then
	backup="${1:?backup dir}"
else
	backup="$(sed -n 1p "$state/pending")"
fi
[ -f "$backup/meta" ] || { echo "no backup at $backup" >&2; exit 2; }
# shellcheck source=/dev/null
. "$backup/meta"
# shellcheck source=/dev/null
. "$here/ifup-unit.sh"

if [ -e "$backup/rolled-back" ]; then
	rm -f "$state/pending"
	exit 0
fi

# Every command that may start a daemon (ifup runs dhclient) gets fd 9 closed: a daemon must not keep the lock.
echo "neo-net: rolling back to the configuration saved in $backup"
case "$STACK" in
ifupdown)
	# A bridge ifup that is still starting (the apply unit's, when the timer fires first) must not re-create br0 meanwhile.
	[ "$mode" = boot ] || systemctl stop neo-net-ifup.service 2>/dev/null || true
	[ "$mode" = boot ] || ifdown br0 9>&- || true
	install -m 0644 -o root -g root "$backup/interfaces" /etc/network/interfaces
	if [ -e /sys/class/net/br0 ]; then
		ip link set br0 down || true
		ip link delete br0 type bridge || true
	fi
	# At boot nothing is configured yet: networking.service brings the NIC up from the restored file. Otherwise the NIC
	# comes back in its own unit, so its DHCP client outlives this one (ifup-unit.sh). The unit is tried twice: the switch
	# port may still be learning after the NIC left the bridge. Only then a bare ifup, which runs in this unit: its client
	# dies when this unit ends, so that case is logged loudly.
	if [ "$mode" != boot ] && ! ifup_unit "$NIC" 9>&-; then
		echo "neo-net: ifup $NIC through its unit failed; trying once more after 5 s" >&2
		sleep 5
		if ! ifup_unit "$NIC" 9>&-; then
			msg="neo-net: $NIC is up only through a DHCP client that dies with this rollback unit: its lease will not be renewed. Reboot the host."
			echo "$msg" >&2
			if command -v logger >/dev/null 2>&1; then logger -t neo-net -p daemon.crit "$msg"; fi
			ifup "$NIC" 9>&- || true
		fi
	fi
	;;
networkmanager)
	# Backups from before the uuid was saved have none: they fall back to the profile name, as they always did.
	[[ "${PROFILE_UUID:-}" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || PROFILE_UUID=""
	if [ "$mode" = boot ]; then
		# NetworkManager is not running yet: remove the two profiles it would load, and let the old profile autoconnect again.
		for f in /etc/NetworkManager/system-connections/*.nmconnection; do
			[ -f "$f" ] || continue
			if grep -qx -e 'id=br0' -e 'id=br0-port' "$f"; then
				rm -f "$f"
			elif [ -n "$PROFILE_UUID" ] && [ "${PROFILE_AUTOCONNECT:-yes}" = yes ] && grep -qx "uuid=$PROFILE_UUID" "$f"; then
				sed -i '/^autoconnect=false$/d' "$f"
			fi
		done
	else
		nmcli connection delete br0-port || true
		nmcli connection delete br0 || true
		if [ -n "$PROFILE_UUID" ]; then
			nmcli connection modify uuid "$PROFILE_UUID" connection.autoconnect "${PROFILE_AUTOCONNECT:-yes}" || true
			nmcli connection up uuid "$PROFILE_UUID" || true
		else
			nmcli connection up -- "$PROFILE" || true
		fi
	fi
	;;
*)
	echo "unknown stack: $STACK" >&2
	exit 2
	;;
esac
touch "$backup/rolled-back"
rm -f "$state/pending"
echo "neo-net: rolled back"
