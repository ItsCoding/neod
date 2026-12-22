#!/usr/bin/env bash
# Puts the network back as it was before the bridge. Callers:
#   rollback.sh BACKUP_DIR   the timer unit neo-net-rollback (nobody confirmed in time) and apply.sh (a step failed)
#   rollback.sh --pending    an installer run that finds a change that was never confirmed
#   rollback.sh --boot       neo-net-boot-rollback.service, early at boot, before the network comes up: files only
# Safe to run more than once. It does nothing unless /var/lib/neo-net/pending exists: neo-net-confirm removes that
# marker, and so does a finished rollback. The lock is shared with neo-net-confirm, so one of the two wins cleanly.
# `rolled-back` and the removal of `pending` mean that the old configuration is back (NetworkManager down: its files are
# restored and it has been started again). When that fails the script exits 1 and leaves `pending`: the boot unit and the next
# installer run try again.
# `rollback-failed` in the backup folder is written before the first change and removed by the last step. It is there while a
# rollback runs and after one died or exited 1 halfway: neo-net-confirm refuses to confirm such a change (the box is half
# restored), and the installer's guard no longer takes a still-armed timer for a change that waits for confirmation.
set -euo pipefail

# nmcli prints some words translated ("running"), and this script compares one: it reads the tools in C, whatever the
# system language is (the timer unit and the boot unit get the locale of /etc/locale.conf from systemd).
export LC_ALL=C

state="${NEO_NET_STATE:-/var/lib/neo-net}"
# Where NetworkManager keeps its profiles, and the kernel's list of network devices (the tests point both at a temp tree).
nm_keyfiles="${NEO_NM_KEYFILES:-/etc/NetworkManager/system-connections}"
sysnet="${NEO_NET_SYSFS:-/sys/class/net}"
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
	rm -f "$state/pending" "$backup/rollback-failed"
	exit 0
fi

# Every command that may start a daemon (ifup runs dhclient) gets fd 9 closed: a daemon must not keep the lock.
echo "neo-net: rolling back to the configuration saved in $backup"
touch "$backup/rollback-failed"
case "$STACK" in
ifupdown)
	# A bridge ifup that is still starting (the apply unit's, when the timer fires first) must not re-create br0 meanwhile.
	[ "$mode" = boot ] || systemctl stop neo-net-ifup.service 2>/dev/null || true
	[ "$mode" = boot ] || ifdown br0 9>&- || true
	install -m 0644 -o root -g root "$backup/interfaces" /etc/network/interfaces
	if [ -e "$sysnet/br0" ]; then
		ip link set br0 down || true
		ip link delete br0 type bridge || true
	fi
	# The ifupdown hook of bridge-utils sets `addrgenmode none` on a bridge port (no link-local address), and the mode stays
	# on the card after it left the bridge: its old `inet6 auto` stanza would find no link-local address, no router
	# solicitation source, until the next reboot. Only when the card's mode really is another one than the saved one (so never
	# for a card the bridge did not reach: apply.sh failed at or before `ifdown NIC`, and ifupdown still lists the card as
	# configured), the mode goes back. ifupdown's own state is cleared first (`ifdown --force`, the old file is in place): with
	# the card listed as configured `ifup` does nothing, and a card taken down for the mode would stay down. The mode takes
	# effect when the link comes up, and the ifup below does that. At boot the card has not been touched yet, and the boot unit
	# changes files only.
	if [ "$mode" != boot ] && [[ "${NIC_ADDRGENMODE:-}" =~ ^(eui64|none|stable_secret|random)$ ]]; then
		now_mode="$(ip -d -o link show dev "$NIC" 2>/dev/null | sed -n 's/.* addrgenmode \([a-z_0-9]*\).*/\1/p' | head -n 1 || true)"
		if [ -n "$now_mode" ] && [ "$now_mode" != "$NIC_ADDRGENMODE" ]; then
			ifdown --force "$NIC" 9>&- >/dev/null 2>&1 || true
			ip link set dev "$NIC" down || true
			if ! ip link set dev "$NIC" addrgenmode "$NIC_ADDRGENMODE"; then
				msg="neo-net: could not set addrgenmode $NIC_ADDRGENMODE on $NIC (it has $now_mode): without a link-local address its IPv6 stays incomplete until the next reboot"
				echo "$msg" >&2
				if command -v logger >/dev/null 2>&1; then logger -t neo-net -p daemon.warning "$msg"; fi
			fi
		fi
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
	# A rollback never leaves the card down: `ifup` does nothing for a card that ifupdown still lists as configured, and a card
	# that is down but listed stays down. Whatever the cause, the card is switched up here (its addresses are still in place).
	if [ "$mode" != boot ]; then
		link_flags="$(ip -o link show dev "$NIC" 2>/dev/null | sed -n 's/^[^<]*<\([^>]*\)>.*/\1/p' | head -n 1 || true)"
		if [ -n "$link_flags" ] && [[ ",$link_flags," != *,UP,* ]]; then
			echo "neo-net: $NIC is down after the rollback; switching it up" >&2
			ip link set dev "$NIC" up || true
		fi
	fi
	;;
networkmanager)
	nm_failed=0
	# Backups from before the uuid was saved have none: they fall back to the profile name, as they always did.
	[[ "${PROFILE_UUID:-}" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || PROFILE_UUID=""
	# Through the files NetworkManager loads when it starts (what the boot path does, and what is left when NetworkManager
	# cannot be reached): the two profiles go, the old profile may autoconnect again, and the bridge device that is still in the
	# kernel goes too, so that the NIC is free when NetworkManager comes back and activates the old profile. Returns 1 when a
	# step failed; the caller then keeps `pending`.
	restore_through_files() {
		local f rc=0
		for f in "$nm_keyfiles"/*.nmconnection; do
			[ -f "$f" ] || continue
			if grep -qx -e 'id=br0' -e 'id=br0-port' "$f"; then
				rm -f "$f" || rc=1
			elif [ -n "$PROFILE_UUID" ] && [ "${PROFILE_AUTOCONNECT:-yes}" = yes ] && grep -qx "uuid=$PROFILE_UUID" "$f"; then
				sed -i '/^autoconnect=false$/d' "$f" || rc=1
			fi
		done
		if [ -e "$sysnet/br0" ]; then
			ip link set br0 down || true
			ip link delete br0 type bridge || rc=1
		fi
		return "$rc"
	}
	# Through NetworkManager: the profiles go with their devices, the old one is switched on. Returns 1 unless br0 and its
	# port are shown to be gone and the old profile's autoconnect is back (a failure to bring the old profile up is not one:
	# it autoconnects).
	restore_through_nmcli() {
		local names rc=0
		nmcli connection delete br0-port || true
		nmcli connection delete br0 || true
		# A delete that fails because the profile is gone is fine; one that fails for another reason shows in the list.
		names="$(nmcli -t -g NAME connection show 2>/dev/null)" || return 1
		if grep -qx -e br0 -e br0-port <<<"$names"; then rc=1; fi
		if [ -n "$PROFILE_UUID" ]; then
			nmcli connection modify uuid "$PROFILE_UUID" connection.autoconnect "${PROFILE_AUTOCONNECT:-yes}" || rc=1
			nmcli connection up uuid "$PROFILE_UUID" || true
		else
			nmcli connection up -- "$PROFILE" || true
		fi
		return "$rc"
	}
	# nmcli translates the word it prints: LC_ALL=C (top of the script) makes it "running".
	nm_running() { [ "$(nmcli -t -g RUNNING general 2>/dev/null)" = running ]; }
	# Starts NetworkManager and waits until it answers. Why it may be down: stopped by hand, crashed (its unit restarts it, until
	# the start limit stops that: reset-failed clears the limit), being upgraded (the package's own start follows and reads the
	# same files), masked (the start fails; a mask is somebody's decision and is not undone here). The unit may take minutes to
	# give up (a long TimeoutStartSec), so the wait is bounded: past it the start counts as failed (the job goes on in systemd,
	# and NetworkManager that comes up later reads the restored files).
	start_networkmanager() {
		echo "neo-net: NetworkManager is not running; starting it so that the old profile comes back" >&2
		systemctl reset-failed NetworkManager.service 2>/dev/null || true
		timeout 60 systemctl start NetworkManager.service 9>&- || return 1
		for _ in $(seq 1 15); do
			nm_running && return 0
			sleep 1
		done
		return 1
	}
	if [ "$mode" = boot ]; then
		# NetworkManager is not running yet, and starts by itself later.
		restore_through_files || nm_failed=1
	elif nm_running && restore_through_nmcli; then
		:
	else
		# NetworkManager is down (stopped, crashed, upgrading, restarting for longer than the apply unit waited) or did not do
		# it: it cannot be asked, so the files are changed, and it finds the old configuration when it starts.
		echo "neo-net: NetworkManager did not restore the old configuration; restoring through its files" >&2
		restore_through_files || nm_failed=1
		# Outside boot nothing else starts it: br0 (which may have been reachable on its kernel address) is gone now, and the
		# NIC has no network until NetworkManager runs.
		if [ "$nm_failed" = 0 ] && ! nm_running; then
			start_networkmanager || nm_failed=2
		fi
		# A running one keeps the profiles it has in memory until it reloads (it may have read the old files a moment before).
		if [ "$nm_failed" = 0 ] && nm_running; then nmcli connection reload || true; fi
	fi
	if [ "$nm_failed" = 1 ]; then
		# `pending` stays and `rolled-back` is not written: the boot unit restores the files at the next boot, and an
		# installer run finds the change still pending and tries again. Nothing may say that the old network is back.
		echo "neo-net: could not restore the NetworkManager files; the change stays pending and is rolled back at the next boot (or by the next install.sh run)" >&2
		exit 1
	elif [ "$nm_failed" = 2 ]; then
		# The files are right but the old network is not up: not "rolled back". `pending` stays for the same reasons.
		echo "neo-net: the old NetworkManager files are back, but NetworkManager could not be started, so the network is NOT up. Start it (systemctl start NetworkManager) or reboot; the change stays pending until a rollback finishes (the next boot, or the next install.sh run)" >&2
		exit 1
	fi
	;;
*)
	echo "unknown stack: $STACK" >&2
	exit 2
	;;
esac
touch "$backup/rolled-back"
rm -f "$backup/rollback-failed" "$state/pending"
echo "neo-net: rolled back"
