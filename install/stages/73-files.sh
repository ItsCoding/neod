# shellcheck shell=bash disable=SC2034
# Stage 73: the file browser's two services (docs/files-browser.md). Both are socket-activated, one helper per connection
# (Accept=yes), and neither is ssh:
#   neo-files-host.socket   /run/neo-files/host.sock   helper as the LOGIN USER (home, /etc, /var/log ... the whole file
#                           system with that user's own permissions; the account the terminal sessions run as)
#   neo-files-roots.socket  /run/neo-files/roots.sock  helper as the NEO user in a sandbox that sees the live NAS mounts
#                           (/mnt/neo, /srv/stacks, /var/lib/libvirt/images), because neo.service itself cannot write there
# The sockets are root:neo 0660 in a root:neo 0750 directory: root and the neo user. The root helper (neo-helper) is not
# involved and is not widened. The login user comes from NEO_LOGIN_USER (written by stage 60); the unit of the host
# service takes it from a drop-in, so a different login user on a later install only rewrites that file.

files_login_user="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)"
[ -n "$files_login_user" ] || die "files: no NEO_LOGIN_USER in $NEO_ENV_FILE (stage 60 sets it)"
getent passwd "$files_login_user" >/dev/null || die "files: the login user does not exist: $files_login_user"

files_dropin_dir="$NEO_SYSTEMD_DIR/neo-files-host@.service.d"
files_dropin="$files_dropin_dir/10-login-user.conf"
files_dropin_text="# written by the neo installer (stage 73): the account the terminal sessions run as
[Service]
User=$files_login_user"

files_changed=0
for unit in neo-files-host.socket neo-files-host@.service neo-files-roots.socket neo-files-roots@.service; do
	if ! cmp -s "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"; then
		install -m 0644 -o root -g root "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"
		files_changed=1
	fi
done
if [ "$(cat "$files_dropin" 2>/dev/null || true)" != "$files_dropin_text" ]; then
	install -d -m 0755 -o root -g root "$files_dropin_dir"
	printf '%s\n' "$files_dropin_text" >"$files_dropin"
	chmod 0644 "$files_dropin"
	files_changed=1
fi
if [ "$files_changed" -eq 1 ]; then
	systemctl daemon-reload
	log "installed the file services (host: as $files_login_user, roots: as $NEO_USER)"
fi
systemctl enable --quiet neo-files-host.socket neo-files-roots.socket
for socket in neo-files-host.socket neo-files-roots.socket; do
	if [ "$files_changed" -eq 1 ] || ! systemctl is-active --quiet "$socket"; then
		# A changed socket unit only applies after a restart of the socket.
		systemctl restart "$socket"
	fi
done
# The directory is the neo group by number (see stage 67): after an uninstall and install on the same boot the group is new.
if [ -d "$NEO_FILES_RUN" ]; then
	chgrp "$NEO_USER" "$NEO_FILES_RUN"
fi
for socket in host.sock roots.sock; do
	if [ -S "$NEO_FILES_RUN/$socket" ] && [ "$(stat -c %G "$NEO_FILES_RUN/$socket")" != "$NEO_USER" ]; then
		systemctl restart neo-files-host.socket neo-files-roots.socket
		chgrp "$NEO_USER" "$NEO_FILES_RUN"
		break
	fi
done
if [ "$files_changed" -eq 0 ]; then
	log "files: no change"
fi

# ---- the login user's folders in the home folder (own section: tests/unit-scripts/install-home-stage.test.ts runs it) ----
# Documents, Downloads and Pictures when they are missing, and ~/.neo/{deploy,logs,uploads} (0700). Done AS the login user by
# tools/home-folders.sh (fed on stdin, so the user needs no read access to the release): root never writes in a user's home,
# what is made belongs to that user, and nothing that exists is touched. install.sh calls files_home_tidy once at the end.
files_home_run() { # files_home_run <script in tools/> <argument>...
	local script="$1"
	shift
	setsid --wait runuser -u "$files_login_user" -- bash -s -- "$@" <"$HERE/tools/$script"
}
files_home="$(getent passwd "$files_login_user" | cut -d: -f6)"
if [ -n "$files_home" ] && [ -d "$files_home" ] && [ ! -L "$files_home" ]; then
	files_home_made="$(files_home_run home-folders.sh "$files_home")" \
		|| warn "could not make the folders in $files_home as $files_login_user (see above); neod works without them"
	[ -z "$files_home_made" ] || log "home folder of $files_login_user: $(printf '%s' "$files_home_made" | tr '\n' ',' | sed 's/,$//')"
else
	warn "the home folder of $files_login_user ($files_home) is not a plain folder; Documents, Downloads, Pictures and ~/.neo were not made"
fi

# Tidies ~/.neo/deploy and ~/.neo/logs as the login user (tools/home-tidy.sh). Called by install.sh after the stages. A failure
# here never fails the install.
files_home_tidy() { # files_home_tidy <folder this install runs from>
	[ -n "${files_home:-}" ] && [ -d "$files_home" ] && [ ! -L "$files_home" ] || return 0
	files_home_run home-tidy.sh "$files_home" "$1" || warn "could not tidy $files_home/.neo as $files_login_user (see above)"
}
