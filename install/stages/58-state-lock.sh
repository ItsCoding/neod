# shellcheck shell=bash disable=SC2034
# Stage 58: the encrypted state volume (docs/superpowers/specs/2026-11-26-state-encryption-design.md). Dormant: it does
# nothing unless /etc/neo/state-lock.conf exists (written by the conversion), so a host that was never converted installs and
# boots exactly as before.
#
# When the config is there (the installer runs while the volume is open and bound; stage 10 refused it otherwise):
#   group      neo-unlock (the unlock socket's group: the lock page's dynamic user and neo, which reads the attempts file)
#   tools      binds.sh and the two lists in /usr/local/lib/neo/state-lock
#   units      the targets, the mount and binds services, the unlock socket and service and the lock page
#   lock page  the loopback URL of neo's /healthz as an Environment drop-in (neo.env is in the volume, unreadable while locked)
#   locked DNS neo-dns-locked-lan/ts (answer the lock page's name only while locked), the folder /etc/neo/unlock-dns that neo writes
#              their files to, and the drop-in of neo.service that lets it
#   swap       the old swapfile entry of /etc/fstab is commented out (the volume has its own swapfile)
#   units      the unlock units are enabled (the default target becomes neo-locked.target in stage 89, after the wiring: review N2)
#   ssh        see the end: the login user's keys on the readable root
# Which units wait for the unlock (drop-ins, taking them out of multi-user.target) is stage 89, after every stage that enables
# a unit again: see state_lock_wire_units in lib.sh.

if ! state_lock_configured; then
	log "state lock not configured"
	return 0
fi

sl_root="${NEO_STATE_LOCK_ROOT:-}"
sl_units_dir="$sl_root$NEO_SYSTEMD_DIR"
sl_changed=0

# ---- the group of the unlock socket ----
getent group "$NEO_STATE_LOCK_GROUP" >/dev/null || groupadd --system "$NEO_STATE_LOCK_GROUP"
if [[ " $(id -nG "$NEO_USER") " != *" $NEO_STATE_LOCK_GROUP "* ]]; then
	usermod -aG "$NEO_STATE_LOCK_GROUP" "$NEO_USER"
	log "added $NEO_USER to the group $NEO_STATE_LOCK_GROUP (neod reads the unlock attempts)"
	NEO_RESTART=1
fi

# ---- binds.sh and the lists ----
install -d -m 0755 -o root -g root "$sl_root$NEO_STATE_LOCK_LIB"
for sl_file in binds.sh binds.list units.list dropin.conf rewire.sh; do
	sl_mode=0644
	case "$sl_file" in binds.sh | rewire.sh) sl_mode=0755 ;; esac
	if ! cmp -s "$HERE/state-lock/$sl_file" "$sl_root$NEO_STATE_LOCK_LIB/$sl_file"; then
		install -m "$sl_mode" -o root -g root "$HERE/state-lock/$sl_file" "$sl_root$NEO_STATE_LOCK_LIB/$sl_file"
		sl_changed=1
	fi
done

# ---- the apt hook: a package upgrade enables its units again; rewire.sh puts them behind the unlock again ----
# The script and the drop-in are installed with the lists (the hook runs from that folder, not from a release); the hook is only there
# while the lock is configured.
install -d -m 0755 -o root -g root "$sl_root$NEO_APT_CONF_DIR"
if ! cmp -s "$HERE/state-lock/apt-hook.conf" "$sl_root$NEO_APT_CONF_DIR/53neo-state-lock"; then
	install -m 0644 -o root -g root "$HERE/state-lock/apt-hook.conf" "$sl_root$NEO_APT_CONF_DIR/53neo-state-lock"
fi

# ---- the unit files ----
for sl_unit in $NEO_STATE_LOCK_UNITS; do
	if ! cmp -s "$HERE/units/$sl_unit" "$sl_units_dir/$sl_unit"; then
		install -m 0644 -o root -g root "$HERE/units/$sl_unit" "$sl_units_dir/$sl_unit"
		sl_changed=1
	fi
done

# ---- the lock page: its TLS folder (the files arrive from neo, see unlock-tls) and the health URL of the panel ----
install -d -m 0750 -o root -g "$NEO_STATE_LOCK_GROUP" "$sl_root$NEO_UNLOCK_TLS_DIR"
if [ -f "$NEO_ENV_FILE" ]; then
	sl_health="[Service]
Environment=NEO_UNLOCK_HEALTH_URL=$(local_url)/healthz"
	sl_health_dir="$sl_units_dir/neo-unlock-web.service.d"
	if [ "$(cat "$sl_health_dir/50-neo-health.conf" 2>/dev/null || true)" != "$sl_health" ]; then
		install -d -m 0755 -o root -g root "$sl_health_dir"
		printf '%s\n' "$sl_health" >"$sl_health_dir/50-neo-health.conf"
		chmod 0644 "$sl_health_dir/50-neo-health.conf"
		sl_changed=1
	fi
else
	warn "state lock: $NEO_ENV_FILE is not readable, the lock page keeps its default health URL (127.0.0.1:8080)"
fi

# ---- the root helper may write the share units to tmpfs and the volume, and the lock page's certificate ----
sl_helper_dir="$sl_units_dir/neo-helper.service.d"
if ! cmp -s "$HERE/state-lock/helper-dropin.conf" "$sl_helper_dir/60-neo-state-paths.conf"; then
	install -d -m 0755 -o root -g root "$sl_helper_dir"
	install -m 0644 -o root -g root "$HERE/state-lock/helper-dropin.conf" "$sl_helper_dir/60-neo-state-paths.conf"
	sl_changed=1
fi

# ---- the locked-mode DNS: neo may write its two configuration files, which only answer the lock page's name ----
# neo-dns-locked-lan/ts (WantedBy neo-locked.target) read /etc/neo/unlock-dns/<lan|ts>.conf, which neo writes while it runs and only
# when the owner has the matching DNS on. The folder belongs to neo and the group of the dnsmasq user (setgid, like the real one in
# the volume); a host without the gateway has no neo-dns group and no such folder.
if getent group "$NEO_DNS_USER" >/dev/null; then
	install -d -m 0750 -o "$NEO_USER" -g "$NEO_DNS_USER" "$sl_root$NEO_UNLOCK_DNS_DIR"
	chmod 2750 "$sl_root$NEO_UNLOCK_DNS_DIR"
fi
# The real DNS units hand port 53 over: they stop the locked instance themselves right before they bind it (review N1).
for sl_mode in lan ts; do
	sl_dns_dir="$sl_units_dir/neo-dns-$sl_mode.service.d"
	if ! cmp -s "$HERE/state-lock/dns-handover-$sl_mode.conf" "$sl_dns_dir/51-neo-dns-handover.conf"; then
		install -d -m 0755 -o root -g root "$sl_dns_dir"
		install -m 0644 -o root -g root "$HERE/state-lock/dns-handover-$sl_mode.conf" "$sl_dns_dir/51-neo-dns-handover.conf"
		sl_changed=1
	fi
done
sl_neo_dir="$sl_units_dir/neo.service.d"
if ! cmp -s "$HERE/state-lock/neo-dropin.conf" "$sl_neo_dir/61-neo-unlock-dns.conf"; then
	install -d -m 0755 -o root -g root "$sl_neo_dir"
	install -m 0644 -o root -g root "$HERE/state-lock/neo-dropin.conf" "$sl_neo_dir/61-neo-unlock-dns.conf"
	sl_changed=1
	NEO_RESTART=1
fi

# ---- LLMNR off (E3b review 14, m7): while locked only sshd, tailscaled and the lock page may listen ----
# systemd-resolved listens for LLMNR on 5355 on every address by default; NetworkManager hands its own setting to resolved per connection.
# Only the files are written; resolved is restarted (its listener goes away), NetworkManager applies its file at the next connection.
sl_resolved_changed=0
if [ -e "$sl_root/usr/lib/systemd/system/systemd-resolved.service" ] || [ -e "$sl_root/lib/systemd/system/systemd-resolved.service" ]; then
	if ! cmp -s "$HERE/state-lock/resolved-no-llmnr.conf" "$sl_root$NEO_RESOLVED_DROPIN"; then
		install -d -m 0755 -o root -g root "$(dirname "$sl_root$NEO_RESOLVED_DROPIN")"
		install -m 0644 -o root -g root "$HERE/state-lock/resolved-no-llmnr.conf" "$sl_root$NEO_RESOLVED_DROPIN"
		sl_resolved_changed=1
	fi
fi
if [ -d "$sl_root/etc/NetworkManager" ] && ! cmp -s "$HERE/state-lock/nm-no-llmnr.conf" "$sl_root$NEO_NM_DROPIN"; then
	install -d -m 0755 -o root -g root "$(dirname "$sl_root$NEO_NM_DROPIN")"
	install -m 0644 -o root -g root "$HERE/state-lock/nm-no-llmnr.conf" "$sl_root$NEO_NM_DROPIN"
	log "state lock: NetworkManager's LLMNR setting is off in $NEO_NM_DROPIN (it applies at the next connection)"
fi
if [ "$sl_resolved_changed" -eq 1 ]; then
	systemctl try-restart systemd-resolved.service || warn "state lock: systemd-resolved could not be restarted; LLMNR (5355) stops listening at the next boot"
fi

[ "$sl_changed" -eq 0 ] || systemctl daemon-reload

# A host that already boots locked: wire the units now (stage 89 does it again and changes nothing). A release that adds a line to
# units.list must not leave that unit without its drop-in for the stages in between: at the next locked boot it would start from the
# empty root (review N2).
if [ "$(systemctl get-default)" = neo-locked.target ]; then
	state_lock_wire_units
fi

# ---- swap: the volume has its own swapfile, the root's must not be used ----
if [ -f "$sl_root$NEO_FSTAB" ]; then
	if [ -e "$sl_root$NEO_STATE_MOUNT/swapfile" ]; then
		sl_fstab="$(awk '
			$1 ~ /^\// && $1 !~ /^\/dev\// && $3 == "swap" { print "#neo-state: " $0; next }
			{ print }' "$sl_root$NEO_FSTAB")"
		if [ "$sl_fstab" != "$(cat "$sl_root$NEO_FSTAB")" ]; then
			# cp -p first: the new file keeps the mode and owner of the old one.
			cp -p "$sl_root$NEO_FSTAB" "$sl_root$NEO_FSTAB.neo-new"
			printf '%s\n' "$sl_fstab" >"$sl_root$NEO_FSTAB.neo-new"
			mv -f "$sl_root$NEO_FSTAB.neo-new" "$sl_root$NEO_FSTAB"
			log "the swapfile line of $NEO_FSTAB is commented out (the volume has its own swapfile)"
		fi
	else
		warn "state lock: $NEO_STATE_MOUNT/swapfile does not exist, so the swap line of $NEO_FSTAB is left as it is"
	fi
fi

# ---- a bind list that grew ----
# A release can add a line to binds.list. The host runs with the old list bound, so the new target is not bound and has no source in
# the volume: `binds.sh up` creates the source (seeded with what the root holds there) and binds it now, while the host is unlocked,
# instead of at the next boot (review I9). The installer stops here when that fails.
if ! "$sl_root$NEO_STATE_LOCK_LIB/binds.sh" check >/dev/null 2>&1; then
	log "state lock: the bind list has targets that are not bound yet, binding them"
	"$sl_root$NEO_STATE_LOCK_LIB/binds.sh" up ||
		die "state lock: the new targets of the bind list could not be bound (binds.sh up above). Fix that, then run the installer again."
fi
# What `up` seeded from the root is in the volume now, verified, and the root still holds its plaintext below the bind (the names of
# logs, of NAS hosts): empty it and trim the root (review N4). Never at boot, only here, unlocked, with the owner running the installer.
"$sl_root$NEO_STATE_LOCK_LIB/binds.sh" scrub ||
	warn "state lock: the root's copy of the new targets could not be emptied (binds.sh scrub above); verify.sh reports what is left"

# ---- the lock units ----
for sl_unit in neo-unlock-open.socket neo-unlock-web.service neo-dns-locked-lan.service neo-dns-locked-ts.service; do
	case "$(systemctl is-enabled -- "$sl_unit" 2>/dev/null || true)" in
	enabled | enabled-runtime) ;;
	*) systemctl enable --quiet "$sl_unit" ;;
	esac
done
# The socket must be listening at once: a host that boots into neo-locked.target has no other way to open the volume.
systemctl is-active --quiet neo-unlock-open.socket || systemctl start neo-unlock-open.socket

# ---- neo-unlock: the console and ssh way to open the volume ----
if ! cmp -s "$HERE/bin/neo-unlock" "$sl_root/usr/local/sbin/neo-unlock"; then
	install -d -m 0755 -o root -g root "$sl_root/usr/local/sbin"
	install -m 0755 -o root -g root "$HERE/bin/neo-unlock" "$sl_root/usr/local/sbin/neo-unlock"
fi

# ---- ssh keys on the readable root ----
# While locked, /home is an empty folder on the root, so sshd cannot read ~/.ssh/authorized_keys: the login user's keys are copied
# to /etc/ssh/authorized_keys/<user> (root:root 0644, once: an existing file is the owner's and stays) and sshd reads that file
# first and ~/.ssh/authorized_keys second (neo's own terminal key stays in the volume: it is useless while locked). The drop-in
# is checked with `sshd -t` before sshd reloads, and taken back if the check fails.
sl_login="${LOGIN_USER:-$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER 2>/dev/null || true)}"
if [ -z "$sl_login" ]; then
	warn "state lock: no login user is known (NEO_LOGIN_USER in $NEO_ENV_FILE), so no ssh keys were copied to $NEO_SSH_AUTH_DIR: ssh logins work only after the unlock"
elif [[ ! "$sl_login" =~ ^[a-z_][a-z0-9_.-]*$ ]]; then
	warn "state lock: not a valid login user name: $sl_login (ssh keys not copied)"
else
	sl_home="$(getent passwd "$sl_login" | cut -d: -f6)"
	sl_keys_src="$sl_home/.ssh/authorized_keys"
	sl_keys_dst="$sl_root$NEO_SSH_AUTH_DIR/$sl_login"
	if [ -e "$sl_keys_dst" ]; then
		log "state lock: $NEO_SSH_AUTH_DIR/$sl_login exists and stays as it is"
	elif [ -f "$sl_keys_src" ]; then
		# neo's own terminal key (comment neo-terminal, from=127.0.0.1) is not copied: it is meant for neo, which runs only after the unlock.
		sl_keys="$(grep -vF -- "$NEO_KEY_COMMENT" "$sl_keys_src" | grep -Ev '^[[:space:]]*$' || true)"
		if [ -n "$sl_keys" ]; then
			install -d -m 0755 -o root -g root "$sl_root$NEO_SSH_AUTH_DIR"
			printf '%s\n' "$sl_keys" >"$sl_keys_dst.tmp"
			chmod 0644 "$sl_keys_dst.tmp"
			mv -f "$sl_keys_dst.tmp" "$sl_keys_dst"
			log "state lock: copied the ssh keys of $sl_login to $NEO_SSH_AUTH_DIR/$sl_login (ssh works while the host is locked)"
		else
			warn "state lock: $sl_keys_src holds no key of yours (only neod's), so there is no key for ssh while the host is locked; add one to $NEO_SSH_AUTH_DIR/$sl_login"
		fi
	else
		warn "state lock: $sl_keys_src does not exist, so there is no key for ssh while the host is locked; add one to $NEO_SSH_AUTH_DIR/$sl_login"
	fi
	sl_sshd_want="AuthorizedKeysFile $NEO_SSH_AUTH_DIR/%u .ssh/authorized_keys"
	sl_sshd_file="$sl_root$NEO_SSHD_DROPIN"
	if [ "$(cat "$sl_sshd_file" 2>/dev/null || true)" != "$sl_sshd_want" ]; then
		install -d -m 0755 -o root -g root "$(dirname "$sl_sshd_file")"
		sl_sshd_old=
		[ ! -e "$sl_sshd_file" ] || sl_sshd_old="$(cat "$sl_sshd_file")"
		printf '%s\n' "$sl_sshd_want" >"$sl_sshd_file"
		chmod 0644 "$sl_sshd_file"
		if sshd -t >/dev/null 2>&1; then
			systemctl reload ssh.service || warn "state lock: sshd could not be reloaded; the new AuthorizedKeysFile applies at its next start"
		else
			warn "state lock: sshd -t failed with $NEO_SSHD_DROPIN, so the drop-in is taken back"
			if [ -n "$sl_sshd_old" ]; then printf '%s\n' "$sl_sshd_old" >"$sl_sshd_file"; else rm -f "$sl_sshd_file"; fi
		fi
	fi
fi

if state_lock_ssh_keys_differ; then
	warn "state lock: $sl_login's ~/.ssh/authorized_keys and $NEO_SSH_AUTH_DIR/$sl_login differ; ssh uses the second one while the host is locked (it is copied once). Edit it by hand to add or remove a key."
fi
