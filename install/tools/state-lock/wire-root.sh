#!/usr/bin/env bash
# Phase 2, step 5 (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 7): puts the converted root in the state stage 58 and 89 leave
# a host in when the lock is configured, from outside it (the live stick, with the NUC's root mounted read-write at --root). The installer cannot run
# there: it needs a running systemd, the open volume and the network. This does the file work of the two stages with the same files (the install/ folder
# of the release that phase 1 ran from, copied to the USB volume) and lets `chroot <root> systemctl` do the enable/disable/set-default part, which
# works on the files of a chroot without a running manager.
#
#   wire-root.sh --root /mnt/neo-root --install-dir /mnt/neo-staging/neo-install --partuuid UUID --login NAME --state-dir /mnt/neo-newstate
#                [--env-file FILE] [--staging DIR] [--no-default-target]
#                (--state-dir: where the new volume is mounted now; its swapfile decides whether fstab's swap line goes. --env-file: the neo.env
#                 to read the bind and LAN addresses from; after step 3 of convert.sh the root's own /etc/neo/neo.env is empty, the volume holds it.
#                 --staging: where the USB volume is mounted; its window marker is checked too and removed with the root's, see below)
#
# The window markers (common.sh): a root marker with STATE=window (or a USB marker with it) is refused. Once the wiring is in place the markers go:
# the USB volume's first (with --staging), the root's LAST, with its hold-back drop-ins. A stop between the two leaves only the root's: neo stays held
# back and this is run again; without --staging the USB volume keeps a STATE=ready marker, which rollback.sh reads as a leftover (review 11, C1).
#
#   1. the files of stage 58: the group, /usr/local/lib/neo/state-lock, the unit files and drop-ins, the apt hook, neo-unlock, the ssh keys and the sshd
#      drop-in (phase 1 made them; they stay), the swapfile line of fstab commented out
#   2. /etc/neo/state-lock.conf (partUuid of the new partition): written only after the files above, as the last step before the drop-ins
#   3. the wiring of stage 89 (rewire.sh: the drop-in and `neo-unlocked.target.wants` of every unit of units.list), the lock units enabled
#   4. the lockout check of install/lib.sh against the root; the stray-dependents check cannot run without a manager and is skipped (MUST-PROVE 97)
#   5. only when 4 passed: `systemctl set-default neo-locked.target`. Otherwise the default target stays and the exit code is 4: the host still
#      boots, with the units behind the unlock and ssh and `neo-unlock` working (the owner finishes with the installer after the first unlock).
set -euo pipefail

TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
# shellcheck source-path=SCRIPTDIR
. "$TOOLS/common.sh"

ROOT_DIR=
INSTALL_DIR=
LOGIN=
PARTUUID=
NO_DEFAULT=0
CHECK_ONLY=0
CHROOT_MOUNTS=0
STATE_DIR=
ENV_FILE=
STAGING=

usage() { conv_die "usage: wire-root.sh --root DIR --install-dir DIR --partuuid UUID --login NAME --state-dir DIR [--env-file FILE] [--staging DIR] [--no-default-target]"; }

chroot_run() { chroot "$ROOT_DIR" "$@"; }

# systemctl, sshd and getent in a chroot want /dev and /proc (the live system's, bound in; taken out again at the end). sshd also wants its
# privilege separation directory /run/sshd, which systemd makes at a real boot: a tmpfs on the root's /run holds it for the chroot ("Missing
# privilege separation directory: /run/sshd" made every offline `sshd -T` answer nothing, and the lockout check refuse the visit at step 1; the first
# QEMU dry run found it, E3b bug 2)
chroot_mounts() {
	mount --bind /dev "$ROOT_DIR/dev"
	mount -t proc proc "$ROOT_DIR/proc"
	mount -t tmpfs -o mode=0755 tmpfs "$ROOT_DIR/run"
	mkdir -p "$ROOT_DIR/run/sshd"
	CHROOT_MOUNTS=1
}
chroot_unmounts() {
	conv_exit_rc "$?"
	if [ "$CHROOT_MOUNTS" = 1 ]; then
		umount "$ROOT_DIR/run" 2>/dev/null || true
		umount "$ROOT_DIR/proc" 2>/dev/null || true
		umount "$ROOT_DIR/dev" 2>/dev/null || true
		CHROOT_MOUNTS=0
	fi
	exit "$CONV_RC"
}

# The wiring is in place: the USB volume's marker goes first, the root's last (with its hold-back). See the head of this file.
close_markers() {
	if [ -n "$STAGING" ]; then
		rm -f "$STAGING/$CONV_WINDOW_USB_FILE"
		sync
	elif [ -n "$(conv_window_state "$ROOT_DIR$CONV_WINDOW_ROOT_FILE")" ]; then
		conv_note "no --staging: the USB volume keeps its window marker (STATE=ready). rollback.sh reads it as a leftover of a wired root; remove it with: rm <the USB volume>/$CONV_WINDOW_USB_FILE"
	fi
	conv_window_close_root "$ROOT_DIR"
}

# lib.sh and rewire.sh call these by name: inside the chroot they work on the root's files and units.
systemctl() {
	case "$1" in
	daemon-reload | reload | restart | try-restart | start | stop)
		# no manager here: the files are what counts, the manager reads them at the next boot
		return 0
		;;
	esac
	chroot_run systemctl "$@"
}
sshd() { chroot_run sshd "$@"; }
tailscale() { chroot_run tailscale "$@"; }

install_file() { # mode source destination
	install -d -m 0755 -o root -g root "$(dirname "$3")"
	install -m "$1" -o root -g root "$2" "$3"
}

step_files() {
	local root="$ROOT_DIR" lib="$ROOT_DIR$NEO_STATE_LOCK_LIB" f mode unit sl_login keys_dst fstab_new
	getent_in_root group "$NEO_STATE_LOCK_GROUP" || chroot_run groupadd --system "$NEO_STATE_LOCK_GROUP"
	if chroot_run id "$NEO_USER" >/dev/null 2>&1; then chroot_run usermod -aG "$NEO_STATE_LOCK_GROUP" "$NEO_USER"; fi
	install -d -m 0755 -o root -g root "$lib"
	for f in binds.sh binds.list units.list dropin.conf rewire.sh; do
		mode=0644
		case "$f" in binds.sh | rewire.sh) mode=0755 ;; esac
		install_file "$mode" "$INSTALL_DIR/state-lock/$f" "$lib/$f"
	done
	install_file 0644 "$INSTALL_DIR/state-lock/apt-hook.conf" "$root$NEO_APT_CONF_DIR/53neo-state-lock"
	for unit in $NEO_STATE_LOCK_UNITS; do
		install_file 0644 "$INSTALL_DIR/units/$unit" "$root$NEO_SYSTEMD_DIR/$unit"
	done
	local lock_gid dns_gid
	lock_gid="$(root_id group "$NEO_STATE_LOCK_GROUP")"
	[ -n "$lock_gid" ] || conv_die "the group $NEO_STATE_LOCK_GROUP is not in the root's /etc/group."
	install -d -m 0750 -o root -g "$lock_gid" "$root$NEO_UNLOCK_TLS_DIR"
	local health url
	url="$(local_url)"
	health="[Service]
Environment=NEO_UNLOCK_HEALTH_URL=$url/healthz"
	install -d -m 0755 -o root -g root "$root$NEO_SYSTEMD_DIR/neo-unlock-web.service.d"
	printf '%s\n' "$health" >"$root$NEO_SYSTEMD_DIR/neo-unlock-web.service.d/50-neo-health.conf"
	chmod 0644 "$root$NEO_SYSTEMD_DIR/neo-unlock-web.service.d/50-neo-health.conf"
	install_file 0644 "$INSTALL_DIR/state-lock/helper-dropin.conf" "$root$NEO_SYSTEMD_DIR/neo-helper.service.d/60-neo-state-paths.conf"
	if getent_in_root group "$NEO_DNS_USER"; then
		dns_gid="$(root_id group "$NEO_DNS_USER")"
		install -d -m 0750 -o "$(root_id passwd "$NEO_USER")" -g "$dns_gid" "$root$NEO_UNLOCK_DNS_DIR"
		chmod 2750 "$root$NEO_UNLOCK_DNS_DIR"
	fi
	for f in lan ts; do
		install_file 0644 "$INSTALL_DIR/state-lock/dns-handover-$f.conf" "$root$NEO_SYSTEMD_DIR/neo-dns-$f.service.d/51-neo-dns-handover.conf"
	done
	install_file 0644 "$INSTALL_DIR/state-lock/neo-dropin.conf" "$root$NEO_SYSTEMD_DIR/neo.service.d/61-neo-unlock-dns.conf"
	install_file 0755 "$INSTALL_DIR/bin/neo-unlock" "$root/usr/local/sbin/neo-unlock"
	# LLMNR off (E3b review 14, m7): only sshd, tailscaled and the lock page listen while locked. systemd-resolved's own setting where it is installed,
	# and NetworkManager's where that is (it hands its own LLMNR setting to resolved for every connection)
	if [ -e "$root/usr/lib/systemd/system/systemd-resolved.service" ] || [ -e "$root/lib/systemd/system/systemd-resolved.service" ]; then
		install_file 0644 "$INSTALL_DIR/state-lock/resolved-no-llmnr.conf" "$root$NEO_RESOLVED_DROPIN"
	fi
	if [ -d "$root/etc/NetworkManager" ]; then
		install_file 0644 "$INSTALL_DIR/state-lock/nm-no-llmnr.conf" "$root$NEO_NM_DROPIN"
	fi

	# ssh: phase 1 (readable-root.sh) put the keys and the drop-in there; they must be there now
	sl_login="$LOGIN"
	keys_dst="$root$NEO_SSH_AUTH_DIR/$sl_login"
	[ -s "$keys_dst" ] || conv_die "$NEO_SSH_AUTH_DIR/$sl_login is missing or empty on the root: run readable-root.sh prepare on the host first (ssh would not work while locked)."
	if [ "$(cat "$root$NEO_SSHD_DROPIN" 2>/dev/null || true)" != "AuthorizedKeysFile $NEO_SSH_AUTH_DIR/%u .ssh/authorized_keys" ]; then
		install -d -m 0755 -o root -g root "$(dirname "$root$NEO_SSHD_DROPIN")"
		printf 'AuthorizedKeysFile %s/%%u .ssh/authorized_keys\n' "$NEO_SSH_AUTH_DIR" >"$root$NEO_SSHD_DROPIN"
		chmod 0644 "$root$NEO_SSHD_DROPIN"
		chroot_run sshd -t || conv_die "sshd -t fails with the drop-in $NEO_SSHD_DROPIN on the root."
	fi

	# swap: the volume has its own swapfile, the root's must not be used
	if [ -f "$root$NEO_FSTAB" ] && [ -e "$STATE_DIR/swapfile" ]; then
		fstab_new="$(awk '
			$1 ~ /^\// && $1 !~ /^\/dev\// && $3 == "swap" { print "#neo-state: " $0; next }
			{ print }' "$root$NEO_FSTAB")"
		cp -p "$root$NEO_FSTAB" "$root$NEO_FSTAB.neo-new"
		printf '%s\n' "$fstab_new" >"$root$NEO_FSTAB.neo-new"
		mv -f "$root$NEO_FSTAB.neo-new" "$root$NEO_FSTAB"
	fi
}

# getent in the chroot (a group of the root's own /etc/group, not the live system's)
getent_in_root() { chroot_run getent "$@" >/dev/null 2>&1; }
# The numeric id of a name in the ROOT's /etc/passwd or /etc/group: install(1) here would look the name up in the live system's files (E3b bug 5).
root_id() { # passwd|group name
	chroot_run getent "$1" "$2" | cut -d: -f3
}

step_config() {
	local conf="$ROOT_DIR$NEO_STATE_LOCK_CONF"
	install -d -m 0755 -o root -g root "$ROOT_DIR$NEO_ETC"
	printf '{\n  "version": 1,\n  "partUuid": "%s",\n  "mapper": "neo-state",\n  "mountPoint": "/srv/neo-state"\n}\n' "$PARTUUID" >"$conf.new"
	chmod 0640 "$conf.new"
	chroot_run chown root:"$NEO_USER" "$NEO_STATE_LOCK_CONF.new"
	mv -f "$conf.new" "$conf"
}

step_wire() {
	local unit
	# shellcheck source=/dev/null
	. "$INSTALL_DIR/state-lock/rewire.sh"
	NEO_STATE_LOCK_ROOT="$ROOT_DIR" neo_rewire_units "$INSTALL_DIR/state-lock" || conv_die "the units could not be put behind the unlock (rewire.sh above)."
	for unit in neo-unlock-open.socket neo-unlock-web.service neo-dns-locked-lan.service neo-dns-locked-ts.service; do
		chroot_run systemctl enable --quiet "$unit" || conv_die "$unit could not be enabled on the root."
	done
}

main() {
	trap chroot_unmounts EXIT
	while [ $# -gt 0 ]; do
		case "$1" in
		--root) ROOT_DIR="${2:-}"; shift 2 ;;
		--staging) STAGING="${2:-}"; shift 2 ;;
		--install-dir) INSTALL_DIR="${2:-}"; shift 2 ;;
		--login) LOGIN="${2:-}"; shift 2 ;;
		--partuuid) PARTUUID="${2:-}"; shift 2 ;;
		--state-dir) STATE_DIR="${2:-}"; shift 2 ;;
		--env-file) ENV_FILE="${2:-}"; shift 2 ;;
		--no-default-target) NO_DEFAULT=1; shift ;;
		--check-only) CHECK_ONLY=1; shift ;;
		*) usage ;;
		esac
	done
	[ -n "$ROOT_DIR" ] && [ -n "$INSTALL_DIR" ] && [ -n "$LOGIN" ] || usage
	if [ "$CHECK_ONLY" != 1 ]; then
		[ -n "$PARTUUID" ] && [ -n "$STATE_DIR" ] || usage
		[[ "$PARTUUID" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || conv_die "not a partition UUID: $PARTUUID"
	fi
	[[ "$LOGIN" =~ ^[a-z_][a-z0-9_.-]*$ ]] || conv_die "not a valid login name: $LOGIN"
	if [ "$CHECK_ONLY" != 1 ]; then
		# by hand after a stop (review 10, m-E): only on a volume that step 5 of convert.sh finished. The window marker says it (STATE=ready), and the
		# volume must hold what step 5 writes last: binds.created and the recovery key (without it the key exists only in keyslot 1 and was never shown)
		[ "$(conv_window_state "$ROOT_DIR$CONV_WINDOW_ROOT_FILE")" != window ] ||
			conv_die "the root carries the window marker with STATE=window: step 5 of convert.sh did not finish, so the new volume is not whole. Wiring the root now would lock a host whose state is only on the USB volume. Run rollback.sh --state-part <the neo-state partition> (it puts the state back from the USB volume), then convert.sh again."
		if [ -n "$STAGING" ]; then
			[ -f "$STAGING/.neo-staging" ] || conv_die "--staging $STAGING is not the staging volume of phase 1 (no .neo-staging)."
			[ "$(conv_window_state "$STAGING/$CONV_WINDOW_USB_FILE")" != window ] ||
				conv_die "the USB volume carries the window marker with STATE=window: step 5 of convert.sh did not finish, so the new volume is not whole. Run rollback.sh (it puts the state back from the USB volume). Nothing was changed."
		fi
		[ -s "$STATE_DIR/binds.created" ] && [ -s "$STATE_DIR/recovery/recovery-key" ] ||
			conv_die "$STATE_DIR holds no binds.created or no recovery/recovery-key: step 5 of convert.sh did not finish on this volume. Nothing was changed."
	fi
	[ -f "$INSTALL_DIR/lib.sh" ] || conv_die "$INSTALL_DIR is not the install/ folder of a release (no lib.sh)."
	conv_require_linux_root
	# shellcheck disable=SC2034
	HERE="$INSTALL_DIR"
	# shellcheck source=/dev/null
	. "$INSTALL_DIR/lib.sh"
	# the root's files, not the live system's (neo.env names the bind address and the LAN address)
	NEO_ENV_FILE="$ROOT_DIR$NEO_ENV_FILE"
	if [ -n "$ENV_FILE" ]; then
		[ -f "$ENV_FILE" ] || conv_die "--env-file $ENV_FILE does not exist."
		NEO_ENV_FILE="$ENV_FILE"
	fi
	export NEO_STATE_LOCK_ROOT="$ROOT_DIR"
	# shellcheck disable=SC2034 # read by state_lock_lockout_problems in install/lib.sh
	LOGIN_USER="$LOGIN"
	chroot_mounts
	if [ "$CHECK_ONLY" = 1 ]; then
		local only
		only="$(state_lock_lockout_problems || true)"
		if [ -n "$only" ]; then
			printf '%s\n' "$only" >&2
			return 4
		fi
		conv_say "the lockout check passes against the root"
		conv_done
		return 0
	fi

	conv_say "the files of stage 58 on the root"
	step_files
	conv_say "the configuration, then the wiring of stage 89"
	step_config
	step_wire
	# the root is wired on top of a whole, verified volume: the markers (STATE=ready, checked above) have done their job. The USB volume's goes
	# first, the root's last with its hold-back (review 11, C1)
	close_markers

	conv_say "the lockout check against the root"
	local problems
	problems="$(state_lock_lockout_problems || true)"
	if [ -n "$problems" ]; then
		printf 'the converted host could not be reached after a locked boot:\n%s\n' "$problems" >&2
		conv_warn "the default target is NOT changed. The host boots as before (its units wait for the unlock; ssh and neo-unlock work). Fix the list above, then run the installer after the first unlock."
		return 4
	fi
	if [ "$NO_DEFAULT" = 1 ]; then
		conv_say "--no-default-target: the default target stays as it is"
		conv_done
		return 0
	fi
	chroot_run systemctl set-default neo-locked.target
	conv_say "the default target is neo-locked.target"
	conv_done
}

main "$@"
