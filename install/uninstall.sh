#!/usr/bin/env bash
# Removes neo from this host. Run as root, from /opt/neo/uninstall.sh (or from install/ in the release):
#   sudo bash /opt/neo/uninstall.sh [--purge-data [--yes]] [--keep-state-lock]
# Removes the neo service, /opt/neo, the neo command, neo's tmux config and neo's key in the login user's
# authorized_keys. /var/lib/neo, /etc/neo and the neo user stay unless --purge-data. It never touches tmux sessions,
# sshd, the tmux or openssh packages, or services other phases add: it lists what it left at the end.
#
# On a host with the encrypted state volume (/etc/neo/state-lock.conf) it refuses: without /opt/neo (the unlock service runs from
# it) and the lock units the next boot could not be unlocked, and /var/lib/neo is the volume's. Convert the host back first, or pass
# --keep-state-lock: neo is removed, /opt/neo, the lock units, the lock tools and the config stay (--purge-data is refused then).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# The working directory may be /opt/neo, which is deleted below.
cd /

PURGE=0
ASSUME_YES=0
KEEP_STATE_LOCK=0
while [ $# -gt 0 ]; do
	case "$1" in
	--purge-data) PURGE=1; shift ;;
	--yes) ASSUME_YES=1; shift ;;
	--keep-state-lock) KEEP_STATE_LOCK=1; shift ;;
	*)
		echo "Usage: uninstall.sh [--purge-data [--yes]] [--keep-state-lock]" >&2
		exit 2
		;;
	esac
done

# A host with the encrypted state volume boots into neo-locked.target and is opened by /opt/neo (the unlock service and the page),
# the lock units and /usr/local/lib/neo/state-lock. Removing those leaves no way to unlock but cryptsetup and mount by hand, and
# --purge-data would delete files of the volume (/var/lib/neo, the neo.env bind). Nothing has been changed when this refuses.
if state_lock_configured; then
	if [ "$KEEP_STATE_LOCK" -ne 1 ]; then
		die "this host has the encrypted state volume configured ($NEO_STATE_LOCK_CONF): removing neod would leave a host that boots locked and cannot be unlocked. Convert it back to plain storage first, or remove neod but keep what unlocking needs (/opt/neo, the lock units and tools, the config) with: uninstall.sh --keep-state-lock"
	fi
	[ "$PURGE" -eq 0 ] || die "--purge-data cannot be used while the state lock is configured: /var/lib/neo and /etc/neo/neo.env belong to the encrypted volume. Convert the host back first."
fi

# /opt/neo holds the unlock service (node, the app's statelock code): it stays on a host with the state lock.
remove_opt_dir() {
	if state_lock_configured; then
		log "the state lock is configured: $NEO_OPT stays (the unlock service runs from it)"
	else
		rm -rf "$NEO_OPT"
	fi
}

[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash uninstall.sh"

# Do not leave a half-confirmed network change behind: wait for it, or restore the old configuration first.
net_pending_guard

# BEGIN authkeys (the same text is in stages/60-terminal-host.sh; a test compares the two)
# Runs as the login user: $1 is the comment that marks neo's line, $2 the home directory, stdin the new line (empty: none).
# Rewrites ~/.ssh/authorized_keys without the lines that end in the marker, then adds the new line. Other lines stay byte
# for byte. The file is replaced only when its content changes. It prints "changed" or "unchanged".
# shellcheck disable=SC2016  # the script is for the other shell
NEO_AUTHKEYS_SCRIPT='
set -eu
umask 077
cd /
marker=$1
home=$2
IFS= read -r line || true
dir=$home/.ssh
file=$dir/authorized_keys
tmp=$dir/.authorized_keys.neo-new
if [ ! -d "$home" ]; then
	echo "the home directory does not exist: $home" >&2
	exit 3
fi
if [ -L "$dir" ] || [ -L "$file" ]; then
	echo "$dir or $file is a symlink; refusing to write through it" >&2
	exit 4
fi
if [ -z "$line" ] && [ ! -f "$file" ]; then
	echo unchanged
	exit 0
fi
if [ -n "$line" ]; then
	mkdir -p "$dir"
	chmod 0700 "$dir"
fi
rm -f "$tmp"
set -C
{
	[ ! -f "$file" ] || awk -v comment="$marker" "\$NF != comment" "$file"
	[ -z "$line" ] || printf "%s\n" "$line"
} >"$tmp"
set +C
if [ -f "$file" ] && cmp -s "$tmp" "$file"; then
	rm -f "$tmp"
	[ -z "$line" ] || chmod 0600 "$file"
	echo unchanged
else
	mv -f "$tmp" "$file"
	echo changed
fi
'
# END authkeys

# Removes neo's line (the one with the neo-terminal comment) from ~user/.ssh/authorized_keys, as that user: root does not
# open, chown or chmod a path inside a home directory the user controls. Other lines stay as they are, and a file
# without a neo line is not rewritten at all.
remove_neo_key() {
	local user="$1" home result
	home="$(getent passwd "$user" | cut -d: -f6)"
	result="$(printf '\n' | setsid --wait runuser -u "$user" -- bash -c "$NEO_AUTHKEYS_SCRIPT" bash "$NEO_KEY_COMMENT" "$home")" \
		|| die "could not update $home/.ssh/authorized_keys as $user (see above)"
	if [ "$result" = changed ]; then
		log "removed neod's line from the authorized_keys of $user"
	else
		log "no neod line in the authorized_keys of $user, nothing to remove"
	fi
}

# The user neo is deleted by --purge: what it owns below the iCloud archive folder goes to root, so that no later account inherits
# the uid. What somebody else owns there (the owner's own files, in a folder that was there before neo) is not touched.
neo_icloud_files_to_root() {
	[ -d "$NEO_ICLOUD_DIR" ] || return 0
	find "$NEO_ICLOUD_DIR" -xdev -user "$NEO_USER" -exec chown -h root {} +
}

# The same for the Google Photos import folder: the copy neo made and the folders it made for the owner's Takeout files.
neo_takeout_files_to_root() {
	[ -d "$NEO_TAKEOUT_DIR" ] || return 0
	find "$NEO_TAKEOUT_DIR" -xdev -user "$NEO_USER" -exec chown -h root {} +
}

# The IDs of the Google Photos import worker's images that the installed releases recorded (stage 72).
neo_takeout_image_ids() {
	cat "$NEO_OPT"/releases/*/app/takeout/IMAGE_ID 2>/dev/null | grep -Ex 'sha256:[0-9a-f]{64}' | sort -u || true
}

# The IDs of the iCloud worker's images that the installed releases recorded (stage 72): an image whose tag was moved to another
# image has no tag to be found by.
neo_icloud_image_ids() {
	cat "$NEO_OPT"/releases/*/app/icloud/IMAGE_ID 2>/dev/null | grep -Ex 'sha256:[0-9a-f]{64}' | sort -u || true
}

installed=0
for path in "$NEO_OPT" "$NEO_UNIT" "$NEO_BIN" "$NEO_TMUX_CONF" "$NEO_ETC" "$NEO_STATE"; do
	if [ -e "$path" ]; then installed=1; fi
done
if getent passwd "$NEO_USER" >/dev/null; then installed=1; fi
if [ "$installed" -eq 0 ]; then
	log "neod is not installed on this host, nothing to remove"
	exit 0
fi

# The login user is recorded by the installer; without it the key line cannot be found and is left alone.
login_user=
if [ -f "$NEO_ENV_FILE" ]; then
	login_user="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)"
fi

if [ "$PURGE" -eq 1 ] && [ "$ASSUME_YES" -ne 1 ]; then
	printf 'This deletes the neod database and secret key in %s and %s, and the neo user.\n' "$NEO_STATE" "$NEO_ETC" >&2
	printf 'Type DELETE to confirm: ' >&2
	answer=
	read -r answer || true
	[ "$answer" = DELETE ] || die "not confirmed, nothing was removed"
fi

if [ -e "$NEO_UNIT" ]; then
	if [ "$NEO_UNIT" = /etc/systemd/system/neo.service ] && [ -S /run/neo/stack-sleep-remove.sock ]; then
		log "waking sleeping Docker stacks and removing idle timers"
		# one line per stack ("name: awake" or why not), also when some did not wake
		curl -sS --fail-with-body --max-time 300 --unix-socket /run/neo/stack-sleep-remove.sock -X POST http://localhost/prepare || warn "Some stacks may still be asleep: start them in Docker."
	fi
	log "stopping and disabling neo.service"
	systemctl disable --now neo.service
	rm -f "$NEO_UNIT"
	systemctl daemon-reload
fi
# The markers that switch the sleep gates of Caddy's saved configuration: without them every route goes to its app,
# also when neo was already gone and could not wake anything.
rm -rf "$NEO_GATEWAY_STATE/caddy/sleep"

# Memory's folder of a NAS share is bound the same way (var-lib-neomemorynas.mount).
if [ -e "$NEO_MEMORY_BIND_UNIT" ]; then
	log "unmounting the Memory folder of the NAS share"
	systemctl disable --now var-lib-neomemorynas.mount 2>/dev/null || warn "var-lib-neomemorynas.mount could not be stopped (busy?); it is removed anyway and goes at the next boot"
	if [ "$(head -n 1 "$NEO_MEMORY_BIND_UNIT")" = "# written by neo-helper" ]; then
		rm -f "$NEO_MEMORY_BIND_UNIT"
		systemctl daemon-reload
	else
		warn "$NEO_MEMORY_BIND_UNIT was not written by neo-helper and stays"
	fi
fi

# The Notes folder of a NAS share is a bind mount that only neo-helper manages, and neo-helper goes away below. With neo
# stopped nothing uses it: unmount and disable it and delete the unit (only one that carries neo-helper's marker). The notes
# files on the share stay; the share itself keeps working and stays mounted (see the notes at the end).
if [ -e "$NEO_NOTES_BIND_UNIT" ]; then
	log "unmounting the Notes folder of the NAS share"
	systemctl disable --now var-lib-neonotesnas.mount 2>/dev/null || warn "var-lib-neonotesnas.mount could not be stopped (busy?); it is removed anyway and goes at the next boot"
	if [ "$(head -n 1 "$NEO_NOTES_BIND_UNIT")" = "# written by neo-helper" ]; then
		rm -f "$NEO_NOTES_BIND_UNIT"
		systemctl daemon-reload
	else
		warn "$NEO_NOTES_BIND_UNIT was not written by neo-helper and stays"
	fi
fi
# the unit of earlier builds (a bind onto /var/lib/neo/notesnas) goes the same way
if [ -e "$NEO_LEGACY_NOTES_UNIT" ] && [ "$(head -n 1 "$NEO_LEGACY_NOTES_UNIT")" = "# written by neo-helper" ]; then
	log "unmounting the Notes folder of an earlier build"
	systemctl disable --now var-lib-neo-notesnas.mount 2>/dev/null || warn "var-lib-neo-notesnas.mount could not be stopped (busy?); it is removed anyway and goes at the next boot"
	rm -f "$NEO_LEGACY_NOTES_UNIT"
	systemctl daemon-reload
fi
rmdir "$NEO_NOTES_MOUNT" 2>/dev/null || true
rmdir "$NEO_MEMORY_MOUNT" 2>/dev/null || true

# Memory's search index (stage 81): its index and model are in /var/lib/neo and stay like the rest there.
if [ -e "$NEO_SYSTEMD_DIR/neo-memory.socket" ] || [ -e "$NEO_SYSTEMD_DIR/neo-memory.service" ]; then
	log "stopping and removing neo-memory"
	systemctl disable --now neo-memory.socket 2>/dev/null || true
	systemctl stop neo-memory.service 2>/dev/null || true
	rm -f "$NEO_SYSTEMD_DIR/neo-memory.socket" "$NEO_SYSTEMD_DIR/neo-memory.service"
	systemctl daemon-reload
fi

# neo-helper holds no state: stop it and take its units away.
if [ -e "$NEO_SYSTEMD_DIR/neo-helper.socket" ] || [ -e "$NEO_SYSTEMD_DIR/neo-helper.service" ]; then
	log "stopping and removing neo-helper"
	systemctl disable --now neo-helper.socket 2>/dev/null || true
	systemctl stop neo-helper.service 2>/dev/null || true
	rm -f "$NEO_SYSTEMD_DIR/neo-helper.socket" "$NEO_SYSTEMD_DIR/neo-helper.service"
	systemctl daemon-reload
fi

# Docker's images on a data disk: their place goes before the disk does.
docker_store_remove /srv/disks "$NEO_SYSTEMD_DIR"

# Data disks: after the helper is gone, so nothing mounts one again. Only the mounts and the empty folders go, never a file on a disk.
data_disks_remove /srv/disks "$NEO_SYSTEMD_DIR"

# The tmpfs on /media/neo (stage 63; the folders of removable drives) holds no state. A drive that is still mounted below it keeps the
# tmpfs busy: it stays until the drive is gone, but is no longer mounted at boot.
if [ -e "$NEO_SYSTEMD_DIR/media-neo.mount" ]; then
	log "removing the mount of /media/neo"
	systemctl disable --now media-neo.mount 2>/dev/null || true
	rm -f "$NEO_SYSTEMD_DIR/media-neo.mount"
	systemctl daemon-reload
fi

# The power button service (stage 61) holds no state. With it goes the logind drop-in: logind gets the power key back (a single press
# shuts the host down again), and is told to read its configuration again.
if [ -e "$NEO_SYSTEMD_DIR/neo-power.service" ] || [ -e "$NEO_POWER_LOGIND_DROPIN" ]; then
	log "stopping and removing neo-power and the logind drop-in"
	power_button_remove
fi

# The apt update units (stage 69) have no [Install] section and hold no state: stop a run that is still going, take them away.
# The configuration file neo wrote to /etc/apt/apt.conf.d (automatic security updates) is the owner's to keep or remove.
if [ -e "$NEO_SYSTEMD_DIR/neo-apt-check.service" ]; then
	log "removing the apt update units"
	for unit in neo-apt-check neo-apt-upgrade neo-apt-simulate neo-apt-security-on neo-apt-security-off neo-apt-upgrade-list neo-apt-needrestart neo-apt-restart-services; do
		systemctl stop "$unit.service" 2>/dev/null || true
		rm -f "$NEO_SYSTEMD_DIR/$unit.service"
	done
	systemctl daemon-reload
	# neo's needrestart configuration goes; needrestart itself is the owner's package. The host bundles of auto-update
	# (/var/lib/neo-apt/auto-update: a copy of /etc and the package list of each host update) go with the folder.
	rm -f /etc/needrestart/conf.d/neo.conf
	# stage 69 makes the folder when needrestart is not installed; an empty one goes (rmdir never removes a folder with files)
	rmdir /etc/needrestart/conf.d /etc/needrestart 2>/dev/null || true
	rm -rf /usr/share/neo/apt /var/lib/neo-apt
fi

# The hardware check (stage 78): stop a check that is still running (its script removes the test files), take the unit, the script
# and the folder of its reports away. The Debian packages it installed (smartmontools, memtester, fio, sysbench) are the owner's.
if [ -e "$NEO_SYSTEMD_DIR/neo-hwcheck.service" ] || [ -e "$NEO_SYSTEMD_DIR/neo-hwcheck-boot.service" ]; then
	log "removing the hardware check"
	systemctl stop neo-hwcheck.service 2>/dev/null || true
	systemctl disable neo-hwcheck-boot.service 2>/dev/null || true
	rm -f "$NEO_SYSTEMD_DIR/neo-hwcheck.service" "$NEO_SYSTEMD_DIR/neo-hwcheck-boot.service"
	systemctl daemon-reload
	rm -rf /usr/share/neo/hwcheck /var/lib/neo-hwcheck
fi

# The file browser's two services hold no state either (stage 73): stop the sockets and the connections that are open.
if [ -e "$NEO_SYSTEMD_DIR/neo-files-host.socket" ] || [ -e "$NEO_SYSTEMD_DIR/neo-files-roots.socket" ]; then
	log "stopping and removing the file services"
	systemctl disable --now neo-files-host.socket neo-files-roots.socket 2>/dev/null || true
	systemctl stop 'neo-files-host@*.service' 'neo-files-roots@*.service' 2>/dev/null || true
	rm -f "$NEO_SYSTEMD_DIR/neo-files-host.socket" "$NEO_SYSTEMD_DIR/neo-files-host@.service" \
		"$NEO_SYSTEMD_DIR/neo-files-roots.socket" "$NEO_SYSTEMD_DIR/neo-files-roots@.service"
	rm -rf "$NEO_SYSTEMD_DIR/neo-files-host@.service.d"
	systemctl daemon-reload
fi

# neo Drop's two services and the socket Caddy dials hold no state (stage 74): stop and remove them, and the empty mount points of the file process. The group
# neo-drop stays (a system group, harmless); the Drop folders under /var/lib/neo go with neo's state or stay with it, as the
# owner chose above.
if [ -e "$NEO_SYSTEMD_DIR/neo-drop-files.service" ] || [ -e "$NEO_SYSTEMD_DIR/neo-drop-public.service" ] || [ -e "$NEO_SYSTEMD_DIR/neo-drop-public.socket" ]; then
	log "stopping and removing the Drop services"
	# the socket first: while it listens, a connection would start the public service again
	systemctl disable --now neo-drop-public.socket 2>/dev/null || true
	systemctl disable --now neo-drop-files.service neo-drop-public.service 2>/dev/null || true
	rm -f "$NEO_SYSTEMD_DIR/neo-drop-files.service" "$NEO_SYSTEMD_DIR/neo-drop-public.service" "$NEO_SYSTEMD_DIR/neo-drop-public.socket" "$NEO_DROP_TMPFILES"
	# the runtime folder (links, id files, sockets: all recreated by neo) is not a RuntimeDirectory, so nothing else removes it
	rm -rf "${NEO_DROP_RUN:?}"
	# shellcheck disable=SC2086  # the list is words by design
	rmdir $NEO_DROP_MOUNTS "$NEO_DROP_MOUNT_ROOT" 2>/dev/null || true
	systemctl daemon-reload
fi

# The public sign-in's socket and service hold no state either (stage 74). The group neo-signin stays, as neo-drop does.
if [ -e "$NEO_SYSTEMD_DIR/neo-signin-public.service" ] || [ -e "$NEO_SYSTEMD_DIR/neo-signin-public.socket" ]; then
	log "stopping and removing the sign-in services"
	# the socket first: while it listens, a connection would start the service again
	systemctl disable --now neo-signin-public.socket 2>/dev/null || true
	systemctl stop neo-signin-public.service 2>/dev/null || true
	rm -f "$NEO_SYSTEMD_DIR/neo-signin-public.service" "$NEO_SYSTEMD_DIR/neo-signin-public.socket" "$NEO_SIGNIN_TMPFILES"
	rm -rf "${NEO_SIGNIN_RUN:?}"
	systemctl daemon-reload
fi

# The Network tab's capture units (stage 79) hold no state and serve only neo: stop them, take the owner marks out of the
# firewall, remove the units and the two files that load modules and set sysctls at boot. The packages (conntrack, tcpdump),
# the account neo-flows and the settings that are live now stay (bridged VM traffic may depend on them since).
if [ -e "$NEO_SYSTEMD_DIR/neo-flows-ct.socket" ] || [ -e "$NEO_SYSTEMD_DIR/neo-flows-marks.service" ] || [ -d "$NEO_FLOWS_LIB" ]; then
	log "stopping and removing the network flows units"
	systemctl disable --now neo-flows-ct.socket neo-flows-ctdump.socket neo-flows-pcap.socket neo-flows-marks.service 2>/dev/null || true
	systemctl stop 'neo-flows-ct@*.service' 'neo-flows-ctdump@*.service' 'neo-flows-pcap@*.service' 2>/dev/null || true
	if [ -x "$NEO_FLOWS_LIB/neo-flows-marks.sh" ]; then
		"$NEO_FLOWS_LIB/neo-flows-marks.sh" remove || warn "could not remove the NEO-FLOWS-MARK chain; it only sets connection marks and is gone at the next boot"
	fi
	for flows_unit in $NEO_FLOWS_UNITS; do
		rm -f "$NEO_SYSTEMD_DIR/$flows_unit"
	done
	rm -rf "$NEO_FLOWS_LIB"
	rm -f "$NEO_FLOWS_MODULES" "$NEO_FLOWS_SYSCTL"
	systemctl daemon-reload
fi

# The gateway keeps running (spec 2, anti-goal: removing neo must not take the owner's HTTPS names down). Caddy continues
# from its autosaved configuration, so its binary and bootstrap file move out of /opt/neo (deleted below) to a place of
# their own, and a drop-in points the unit at them. neo's polkit grant for the gateway's units goes away with neo.
if [ -e "$NEO_SYSTEMD_DIR/neo-caddy.service" ]; then
	# neo is gone, so its access to Caddy's admin socket goes too (the kept account must not be able to POST /load).
	if getent passwd "$NEO_USER" >/dev/null && id -nG "$NEO_USER" | tr ' ' '\n' | grep -qx "$NEO_CADDY_USER"; then
		log "removing $NEO_USER from the group $NEO_CADDY_USER"
		gpasswd -d "$NEO_USER" "$NEO_CADDY_USER" >/dev/null || warn "could not remove $NEO_USER from the group $NEO_CADDY_USER; do it by hand: gpasswd -d $NEO_USER $NEO_CADDY_USER"
	fi
	# The route of the panel's own name points at 127.0.0.1:<neo's port>; with neo gone, whatever binds that port later
	# would be served under the panel's name and certificate. Caddy autosaves the change. Absent (404: never set up or
	# already removed): fine. Anything else, or no socket while the unit is enabled, is said out loud: the kept Caddy would
	# bring the route back at its next start.
	NEO_PANEL_ROUTE_CMD="curl --unix-socket $NEO_CADDY_RUN/admin.sock -X DELETE http://localhost/id/neo-panel"
	panel_route_left=0
	if [ -S "$NEO_CADDY_RUN/admin.sock" ]; then
		route_code="$(curl -sS --max-time 10 --unix-socket "$NEO_CADDY_RUN/admin.sock" -X DELETE -o /dev/null -w '%{http_code}' http://localhost/id/neo-panel 2>/dev/null || true)"
		case "$route_code" in
			200) log "removed the panel's route from the gateway (the routes of your own apps stay)" ;;
			404) ;;
			*)
				warn "could not remove the panel's route from the gateway (answer: ${route_code:-none}); remove it once Caddy runs, as root: $NEO_PANEL_ROUTE_CMD"
				panel_route_left=1
				;;
		esac
	elif systemctl is-enabled --quiet neo-caddy.service 2>/dev/null; then
		warn "neo-caddy is enabled but its admin socket is missing, so the panel's route stays in its saved configuration; remove it once Caddy runs, as root: $NEO_PANEL_ROUTE_CMD"
		panel_route_left=1
	fi
	if [ -x "$NEO_CADDY_BIN" ]; then
		log "keeping neo-caddy running: its binary moves to $NEO_CADDY_KEPT_DIR"
		install -d -m 0755 -o root -g root "$NEO_CADDY_KEPT_DIR" "$NEO_SYSTEMD_DIR/neo-caddy.service.d"
		install -m 0755 -o root -g root "$NEO_CADDY_BIN" "$NEO_CADDY_KEPT_DIR/caddy"
		if [ -f "$NEO_CADDY_BOOTSTRAP" ]; then
			install -m 0644 -o root -g root "$NEO_CADDY_BOOTSTRAP" "$NEO_CADDY_KEPT_DIR/bootstrap.json"
			rm -f "$NEO_CADDY_BOOTSTRAP"
		fi
		printf '%s\n' '# Written by the neod uninstaller: neod is gone, Caddy keeps serving from its autosaved configuration.' \
			'[Service]' 'ExecStart=' \
			"ExecStart=$NEO_CADDY_KEPT_DIR/caddy run --resume --config $NEO_CADDY_KEPT_DIR/bootstrap.json" \
			>"$NEO_SYSTEMD_DIR/neo-caddy.service.d/10-kept.conf"
		chmod 0644 "$NEO_SYSTEMD_DIR/neo-caddy.service.d/10-kept.conf"
		systemctl daemon-reload
	fi
fi
# The group docker is root-equivalent: the account that stays when the data is kept must not keep it. Docker itself, its
# containers and its images stay.
if getent passwd "$NEO_USER" >/dev/null && id -nG "$NEO_USER" | tr ' ' '\n' | grep -qx docker; then
	log "removing $NEO_USER from the group docker"
	gpasswd -d "$NEO_USER" docker >/dev/null || warn "could not remove $NEO_USER from the group docker; do it by hand: gpasswd -d $NEO_USER docker"
fi
# cloudflared keeps running too (spec 2, anti-goal: published apps stay reachable). Its token moves to a root-owned place
# of its own and a drop-in points the unit at it, so the service survives a reboot and `--purge-data`. neo's access to the
# log goes with neo.
if [ -e "$NEO_CLOUDFLARED_UNIT" ]; then
	if getent passwd "$NEO_USER" >/dev/null && id -nG "$NEO_USER" | tr ' ' '\n' | grep -qx "$NEO_CLOUDFLARED_USER"; then
		gpasswd -d "$NEO_USER" "$NEO_CLOUDFLARED_USER" >/dev/null || warn "could not remove $NEO_USER from the group $NEO_CLOUDFLARED_USER; do it by hand: gpasswd -d $NEO_USER $NEO_CLOUDFLARED_USER"
	fi
	if [ -f "$NEO_CLOUDFLARED_TOKEN" ]; then
		log "keeping neo-cloudflared running: its token moves to $NEO_CLOUDFLARED_KEPT_DIR"
		install -d -m 0700 -o root -g root "$NEO_CLOUDFLARED_KEPT_DIR" "$NEO_SYSTEMD_DIR/neo-cloudflared.service.d"
		install -m 0600 -o root -g root "$NEO_CLOUDFLARED_TOKEN" "$NEO_CLOUDFLARED_KEPT_DIR/tunnel.token"
		printf '%s\n' '# Written by the neod uninstaller: neod is gone, cloudflared keeps serving the published names with this token.' \
			'[Unit]' 'ConditionPathExists=' \
			"ConditionPathExists=$NEO_CLOUDFLARED_KEPT_DIR/tunnel.token" \
			'[Service]' 'ExecStartPre=' \
			"ExecStartPre=+/usr/bin/install -m 0400 -o $NEO_CLOUDFLARED_USER -g $NEO_CLOUDFLARED_USER $NEO_CLOUDFLARED_KEPT_DIR/tunnel.token /run/neo-cloudflared/token" \
			>"$NEO_SYSTEMD_DIR/neo-cloudflared.service.d/10-kept.conf"
		chmod 0644 "$NEO_SYSTEMD_DIR/neo-cloudflared.service.d/10-kept.conf"
		systemctl daemon-reload
	fi
fi
if [ -e "$NEO_GATEWAY_POLKIT_RULE" ]; then
	log "removing the polkit rule for the gateway's units"
	rm -f "$NEO_GATEWAY_POLKIT_RULE"
	systemctl try-restart polkit.service 2>/dev/null || true
fi

# Running background jobs belong to the installation, and the polkit grant for the neo user must not outlive it.
if systemctl is-active --quiet polkit.service || [ -e "$NEO_POLKIT_RULE" ]; then
	systemctl stop 'neo-job-*.service' 2>/dev/null || true
	if [ -e "$NEO_POLKIT_RULE" ]; then
		log "removing the polkit rule for neod's jobs"
		rm -f "$NEO_POLKIT_RULE"
		systemctl try-restart polkit.service 2>/dev/null || true
	fi
fi

if [ -n "$login_user" ] && getent passwd "$login_user" >/dev/null; then
	remove_neo_key "$login_user"
else
	log "no login user recorded in $NEO_ENV_FILE, the neo-terminal key line is left as it is"
fi

# The iCloud worker is neo's own: its containers and images go. The archive below /srv/icloud is the owner's: only an empty
# folder is removed.
if command -v docker >/dev/null 2>&1; then
	docker ps --all --quiet --filter label=dev.neo.icloud | xargs -r docker rm --force >/dev/null 2>&1 || true
	{ docker image ls --quiet local/neo-icloud 2>/dev/null; neo_icloud_image_ids; } | sort -u | xargs -r docker image rm --force >/dev/null 2>&1 || true
fi
rmdir "$NEO_ICLOUD_DIR" 2>/dev/null || true
# The Google Photos import worker is neo's too; the Takeout files and the copy below /srv/takeout are the owner's.
if command -v docker >/dev/null 2>&1; then
	docker ps --all --quiet --filter label=dev.neo.takeout | xargs -r docker rm --force >/dev/null 2>&1 || true
	{ docker image ls --quiet local/neo-takeout 2>/dev/null; neo_takeout_image_ids; } | sort -u | xargs -r docker image rm --force >/dev/null 2>&1 || true
fi
rmdir "$NEO_TAKEOUT_DIR" 2>/dev/null || true

# The worker role (second box, stage 59): box 1 loses its way in first. The drop-in and both key files go, sshd reloads (only when it
# accepts what is left), the forced command and the packed copies of the releases go, and neo gets its nologin shell back (the account
# stays unless --purge-data) with /etc/neo closed again. Nothing on a host that was not a worker or had no package exists to remove.
if [ -e "$NEO_AGENT_SSHD_DROPIN" ] || [ -d "$NEO_SSH_DIR" ] || [ -e "$NEO_AGENT_BIN" ]; then
	log "removing box 1's way in (sshd drop-in, keys, forced command)"
	rm -f "$NEO_AGENT_SSHD_DROPIN" "$NEO_AGENT_SSHD_DROPIN.new" "$NEO_AGENT_SSHD_DROPIN.old"
	rm -rf "$NEO_SSH_DIR"
	rm -f "$NEO_AGENT_BIN"
	rmdir "$NEO_OPT/bin" 2>/dev/null || true
	if command -v sshd >/dev/null 2>&1 && systemctl is-active --quiet ssh.service; then
		if sshd -t 2>/dev/null; then
			systemctl reload ssh.service || warn "sshd could not reload; run: systemctl reload ssh.service"
		else
			warn "sshd does not accept its configuration without $NEO_AGENT_SSHD_DROPIN (sshd -t); fix it, then run: systemctl reload ssh.service"
		fi
	fi
	if getent passwd "$NEO_USER" >/dev/null && [ "$(getent passwd "$NEO_USER" | cut -d: -f7)" = /bin/sh ]; then
		usermod --shell /usr/sbin/nologin "$NEO_USER" || warn "could not give $NEO_USER its nologin shell back; do it by hand: usermod --shell /usr/sbin/nologin $NEO_USER"
	fi
	[ ! -d "$NEO_ETC" ] || chmod 0750 "$NEO_ETC"
fi
# The packed copies of the installed releases (stage 40) are of no use without neo (and /opt/neo may stay with --keep-state-lock).
rm -rf "$NEO_PACKAGES_DIR"

rm -f "$NEO_BIN" "$NEO_TMUX_CONF" "$NEO_DOCKER_DROPIN"
# The drop-in belongs to neo.service, which is gone.
if rmdir "$NEO_DOCKER_DROPIN_DIR" 2>/dev/null; then systemctl daemon-reload; fi
rmdir /usr/share/neo 2>/dev/null || true

if [ "$PURGE" -eq 1 ]; then
	# userdel refuses while a process of the user runs (an admin's neo command, a leftover of the service).
	if pgrep -u "$NEO_USER" >/dev/null 2>&1; then
		log "stopping the processes of $NEO_USER"
		pkill -u "$NEO_USER" || true
		for _ in $(seq 1 10); do
			pgrep -u "$NEO_USER" >/dev/null 2>&1 || break
			sleep 1
		done
		pkill -KILL -u "$NEO_USER" || true
		sleep 1
	fi
	# /opt/neo goes before the user: this script may be /opt/neo/uninstall.sh itself, its open file survives the unlink.
	remove_opt_dir
	log "deleting $NEO_STATE and $NEO_ETC"
	rm -rf "$NEO_STATE"
	neo_etc_remove "$NEO_ETC"
	# The update folder holds an unpacked release, its status and its log (stage 78).
	rm -rf /var/lib/neo-update
	rm -f "$NEO_RECOVERY_FILE"
	# The kept gateway directories belong to root once neo's uid is gone (a later account must not inherit the uid).
	if [ -d "$NEO_GATEWAY_STATE" ]; then chown -R root "$NEO_GATEWAY_STATE"; fi
	neo_icloud_files_to_root
	neo_takeout_files_to_root
	if getent passwd "$NEO_USER" >/dev/null && ! userdel "$NEO_USER"; then
		warn "could not delete the user $NEO_USER; everything else is removed. Delete it by hand: userdel $NEO_USER (a process of the user may still run: pgrep -u $NEO_USER)"
	fi
	if getent group "$NEO_USER" >/dev/null && ! groupdel "$NEO_USER"; then
		warn "could not delete the group $NEO_USER; delete it by hand: groupdel $NEO_USER"
	fi
fi

remove_opt_dir
# The fixed commands of the update unit (stage 78); nothing runs them once neo-helper is gone.
rm -rf /usr/local/lib/neo/update
# The rename script of neo-helper (stage 67). The name the server has stays.
rm -rf /usr/local/lib/neo/host
rm -f /etc/neo/host-rename
# Trivy (stage 71): the pinned binary goes with neo; its database cache and scratch folder are in /var/lib/neo (--purge-data).
rm -f /usr/local/lib/neo/trivy /usr/local/lib/neo/trivy.new
rmdir /usr/local/lib/neo 2>/dev/null || true
# An unpacked release (a failed run keeps one, up to 3 GiB) and its copy are of no use without neo; the status and the log of
# the last run stay unless --purge-data removed the folder above.
rm -rf /var/lib/neo-update/staged /var/lib/neo-update/staged.partial /var/lib/neo-update/release.tar.gz /var/lib/neo-update/release.tar.gz.partial
log "neod is removed"

# What is still running or installed, and how to remove it. None of it is neo's, so none of it is touched here.
sessions=
if [ -n "$login_user" ] && getent passwd "$login_user" >/dev/null; then
	sessions="$(setsid --wait runuser -u "$login_user" -- tmux -L neo ls 2>/dev/null || true)"
fi
echo
echo "Left running or installed (not neod's, not touched):"
if [ -d "$NEO_ICLOUD_DIR" ]; then
	echo "  the iCloud archive in $NEO_ICLOUD_DIR: your photos and files stay."
fi
if [ -d "$NEO_TAKEOUT_DIR" ]; then
	echo "  the Google Photos import in $NEO_TAKEOUT_DIR: your Takeout files and the copy stay."
fi
if [ -n "$sessions" ]; then
	echo "  tmux sessions on the neo socket, user $login_user (end them: runuser -u $login_user -- tmux -L neo kill-server):"
	printf '%s\n' "$sessions" | sed 's/^/    /'
fi
if systemctl is-active --quiet ssh.service; then
	echo "  sshd (ssh.service): running (stop: systemctl disable --now ssh.service)"
fi
echo "  packages tmux and openssh-server (remove: apt-get remove tmux openssh-server)"
if [ -d /var/lib/libvirt/neo-firmware ]; then
	echo "  the UEFI and TPM files neod kept aside, in /var/lib/libvirt/neo-firmware (TPM keys): they stay. Remove the folder by hand"
	echo "    when no machine needs them any more (docs/second-box.md says how to put one back)."
fi
echo "  libvirt, QEMU and swtpm, the pools $NEO_POOL_VMS ($NEO_POOL_VMS_DIR) and $NEO_POOL_ISO ($NEO_POOL_ISO_DIR) with their volumes, and all VMs: they stay."
echo "    neo remains in the groups libvirt and libvirt-qemu until the user is deleted. To remove the VMs' storage by hand:"
echo "    virsh -c qemu:///system pool-destroy $NEO_POOL_VMS; virsh -c qemu:///system pool-undefine $NEO_POOL_VMS (same for $NEO_POOL_ISO), then delete the directories"
if [ -d /sys/class/net/br0/bridge ]; then
	echo "  the bridge br0 (it carries this host's network): it stays. To go back to the plain NIC, restore the saved configuration"
	echo "    (ifupdown: ifdown br0, copy the interfaces file from the newest /var/lib/neo-net/backup-*/ back to /etc/network/interfaces, then bring the NIC up in its own unit (stop and reset-failed neo-net-ifup.service first, it stays loaded after a bridge change): systemd-run --unit=neo-net-ifup --property=Type=oneshot --property=RemainAfterExit=yes --property=TimeoutStartSec=60 /usr/sbin/ifup <nic>;"
	echo "    A bridge port gets no link-local IPv6 address (bridge-utils sets addrgenmode none on it) and keeps that mode afterwards: a card that had an inet6 stanza needs ip link set <nic> down, ip link set <nic> addrgenmode eui64 (or the mode in NIC_ADDRGENMODE of the backup's meta file) before the ifup below;"
	echo "    NetworkManager: nmcli connection delete br0-port br0, then nmcli connection up the old profile)"
fi
if command -v docker >/dev/null 2>&1 || [ -e "$NEO_DOCKER_FW_UNIT" ]; then
	echo "  Docker, its containers, images and volumes, the network neo-proxy, $NEO_STACKS_DIR and $NEO_DATA_DIR (group $NEO_STACKS_GROUP, whose members stay) and the unit neo-docker-firewall.service: they stay."
	echo "    The account $NEO_USER (kept with its data) was taken out of the group docker, which is root-equivalent."
	echo "    The firewall unit stays on purpose: removing it would cut the bridged VMs off the LAN again (Docker drops what they forward)."
	echo "    To remove all of it by hand: stop the stacks (docker compose down in each folder), systemctl disable --now neo-docker-firewall.service, $NEO_DOCKER_LIB/neo-docker-firewall.sh remove,"
	echo "    rm -rf $NEO_DOCKER_LIB $NEO_DOCKER_FW_UNIT, docker network rm neo-proxy, then apt-get purge docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin"
	echo "    (the data is in docker volume ls, $NEO_STACKS_DIR and /var/lib/docker; the group: groupdel $NEO_STACKS_GROUP once nothing uses $NEO_STACKS_DIR)."
fi
nas_units="$(find "$NEO_SYSTEMD_DIR" -maxdepth 1 -name 'mnt-neo-*.mount' -printf '%f\n' 2>/dev/null | sort || true)"
if [ -n "$nas_units" ]; then
	echo "  NFS shares (units neo-helper wrote, they keep working without neod and stay mounted; nothing was unmounted or deleted):"
	printf '%s\n' "$nas_units" | sed 's/^/    /'
	echo "    To remove one by hand (name = the part after mnt-neo-): systemctl disable --now mnt-neo-<name>.automount mnt-neo-<name>.mount,"
	echo "    then delete /etc/systemd/system/mnt-neo-<name>.mount and .automount, systemctl daemon-reload, rmdir /mnt/neo/<name>"
fi
if [ -e "$NEO_NOTES_BIND_UNIT" ]; then
	echo "  The Notes folder of a NAS share (unit var-lib-neonotesnas.mount, $NEO_NOTES_MOUNT): it could not be removed above. The notes files on the share stay."
	echo "    To remove it by hand: systemctl disable --now var-lib-neonotesnas.mount, delete $NEO_NOTES_BIND_UNIT, systemctl daemon-reload, rmdir $NEO_NOTES_MOUNT."
else
	echo "  The notes files on the NAS share (<share>/neo-notes) stay; only the mount of that folder for neod was removed."
fi
echo "  nfs-common and /mnt/neo (remove: apt-get remove nfs-common; rmdir /mnt/neo)"
echo "  VM backups already written to a share stay there (nothing was deleted, they hold the machines' TPM state: keep the share's access list tight). Scheduled backups stop with neod; their records stay in $NEO_STATE."
if [ -e /etc/apt/apt.conf.d/52neo-security-updates ]; then
	echo "  /etc/apt/apt.conf.d/52neo-security-updates (written by Settings > Updates > Automatic security updates): it stays and keeps the daily upgrade as the switch last left it (security archive only when on, off when off). The package unattended-upgrades stays too. To hand it back to the package's own defaults: rm /etc/apt/apt.conf.d/52neo-security-updates; to stop it for good: apt-get remove unattended-upgrades"
fi
echo "  tailscale (package, tailscaled and the login): it stays; remove it with apt-get remove tailscale and delete /etc/apt/sources.list.d/tailscale.list, /usr/share/keyrings/tailscale-archive-keyring.gpg and /etc/sysctl.d/60-neo.conf"
if [ -e "$NEO_SYSTEMD_DIR/neo-caddy.service" ]; then
	echo "  neo-caddy (the gateway): still running from its saved configuration, with its state in $NEO_CADDY_STATE and the DNS token in $NEO_GATEWAY_STATE."
	if [ "${panel_route_left:-0}" -eq 1 ]; then
		echo "    NOT DONE: the panel's route is still in its saved configuration (neod's port is proxied under the panel's name). Once it runs, as root: $NEO_PANEL_ROUTE_CMD"
	fi
	echo "    Remove it: systemctl disable --now neo-caddy; rm -rf $NEO_SYSTEMD_DIR/neo-caddy.service $NEO_SYSTEMD_DIR/neo-caddy.service.d $NEO_CADDY_KEPT_DIR $NEO_CADDY_STATE $NEO_GATEWAY_STATE; userdel $NEO_CADDY_USER; userdel $NEO_DNS_USER; systemctl daemon-reload"
fi
if [ -e "$NEO_SYSTEMD_DIR/neo-dns-ts.service" ] || [ -e "$NEO_SYSTEMD_DIR/neo-dns-lan.service" ]; then
	echo "  neo-dns-ts and neo-dns-lan (the private DNS): still running with their last configuration in $NEO_GATEWAY_STATE/dns (dnsmasq as $NEO_DNS_USER)."
	echo "    Remove them: systemctl disable --now neo-dns-ts neo-dns-lan; rm -f $NEO_SYSTEMD_DIR/neo-dns-ts.service $NEO_SYSTEMD_DIR/neo-dns-lan.service; systemctl daemon-reload"
fi
if [ -e "$NEO_CLOUDFLARED_UNIT" ]; then
	echo "  neo-cloudflared (the Cloudflare Tunnel): still running, so the published names keep working; its token is in $NEO_CLOUDFLARED_KEPT_DIR (root only)."
	echo "    Remove it: systemctl disable --now neo-cloudflared; rm -rf $NEO_CLOUDFLARED_UNIT $NEO_SYSTEMD_DIR/neo-cloudflared.service.d $NEO_CLOUDFLARED_KEPT_DIR $NEO_CLOUDFLARED_LOG_DIR $NEO_CLOUDFLARED_LOGROTATE; apt-get remove cloudflared; userdel $NEO_CLOUDFLARED_USER; systemctl daemon-reload"
fi
if getent passwd "$NEO_FLOWS_USER" >/dev/null; then
	echo "  packages conntrack and tcpdump (network flows), the account $NEO_FLOWS_USER and the kernel settings that are live now (br_netfilter, byte counters): they stay. The boot files that set them were removed."
	echo "    Remove by hand: apt-get remove conntrack tcpdump; userdel $NEO_FLOWS_USER"
fi
if state_lock_configured; then
	echo "  the state lock stays (--keep-state-lock): the lock units and tools, the config and /opt/neo. Without neod the lock page's certificate copy ($NEO_UNLOCK_TLS_DIR) is no longer refreshed: it expires within about 90 days, and from then on the lock page does not start while the host is locked. ssh still works (keys in $NEO_SSH_AUTH_DIR) and so does neo-unlock on the console. Install neod again, or convert the host back to plain storage, before that."
fi
echo "  services of other phases: not touched, remove them with their own uninstall"
if [ "$PURGE" -ne 1 ]; then
	echo "Kept data (remove with: sudo bash /opt/neo/uninstall.sh --purge-data, or delete by hand):"
	echo "  $NEO_STATE (database, secret key), $NEO_ETC (neo.env), the user $NEO_USER"
fi
