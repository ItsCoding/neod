# shellcheck shell=bash disable=SC2034
# Stage 59: the worker role of a second box. install.sh runs this stage on a worker only (neo_stage_runs); it takes over what stage 60
# does for the login user (the panel's terminal key does not exist here) and makes the one way in for box 1:
#
#   /etc/neo/ssh/agent.keys     box 1's control key:  restrict,from="<box 1>" ssh-ed25519 <key> neo-agent
#   /etc/neo/ssh/terminal.keys  box 1's terminal key: a shell as the login user (the key line may be missing: terminal off)
#   /etc/ssh/sshd_config.d/40-neo-agent.conf
#                               for neo: only agent.keys, ForceCommand /opt/neo/bin/neo-agent, no tty, no forwarding, no password;
#                               for the login user: the normal key files plus terminal.keys
#   /opt/neo/bin/neo-agent      the forced command: starts dist/agent/main.js of the active release
#
# Both key files are root's (0644) in a root folder (0755): neo cannot write them, so a process running as neo cannot add a key for
# itself. neo keeps its locked password; its shell becomes /bin/sh, because sshd needs a shell to run a forced command, and that
# happens last, once sshd has accepted the drop-in and applies it to neo. Nothing is printed that could open the box.
# The keys come from --agent-keys (neo_agent_keys_read in lib.sh); a run without it keeps the files that are there.

# Writes $2 plus a newline to $1 (root's 0644), through a new file renamed over the old one; an equal file is left alone.
agent_put() {
	local path="$1" content="$2" tmp="$1.new"
	if [ -f "$path" ] && [ ! -L "$path" ] && printf '%s\n' "$content" | cmp -s - "$path"; then
		chown root:root "$path"
		chmod 0644 "$path"
		return 0
	fi
	rm -f "$tmp"
	install -m 0644 -o root -g root /dev/null "$tmp"
	printf '%s\n' "$content" >"$tmp"
	mv -f "$tmp" "$path"
}

# ---- the packages sshd and tmux (the same as stage 60) ----
installed_ssh=0
if ! command -v tmux >/dev/null 2>&1 || ! dpkg -s openssh-server >/dev/null 2>&1; then
	log "installing tmux and openssh-server"
	export DEBIAN_FRONTEND=noninteractive
	apt-get update -qq
	apt-get install -y -qq --no-install-recommends tmux openssh-server
	installed_ssh=1
fi
if [ "$installed_ssh" -eq 1 ]; then
	log "sshd was installed by the installer and is now enabled and running (Debian defaults: password logins on all interfaces; restrict in /etc/ssh/sshd_config if unwanted)"
elif ! systemctl is-active --quiet ssh.service || ! systemctl is-enabled --quiet ssh.service; then
	log "sshd was not running or not enabled: the installer enabled and started it (Debian defaults: password logins on all interfaces; restrict in /etc/ssh/sshd_config if unwanted)"
fi
systemctl enable --now --quiet ssh.service

# ---- the login user (stage 60's rules; the terminal key of box 1 opens a shell as this user) ----
previous_user="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)"
login_user="${LOGIN_USER:-$previous_user}"
if [ -z "$login_user" ]; then
	login_user="$(getent passwd | awk -F: '$3 >= 1000 && $3 < 60000 && (min == "" || $3 < min) { min = $3; name = $1 } END { print name }')"
	[ -n "$login_user" ] || die "no regular user (uid 1000 or higher) to log in as; create one or pass --login-user NAME"
fi
[[ "$login_user" =~ ^[a-z_][a-z0-9_.-]*$ ]] || die "not a valid login user name: $login_user"
[ "$login_user" != "$NEO_USER" ] || die "the login user cannot be $NEO_USER, the service user"
entry="$(getent passwd "$login_user")" || die "the login user does not exist: $login_user"
IFS=: read -r _ _ login_uid _ _ _ login_shell <<<"$entry"
{ [ "$login_uid" -ge 1000 ] && [ "$login_uid" -lt 60000 ]; } || die "the login user must be a regular account (uid 1000-59999): $login_user"
case "$login_shell" in */nologin | */false) die "the login user has no shell: $login_user" ;; esac
if [ "$login_user" != "$previous_user" ] && [ "$ASSUME_YES" -ne 1 ] && [ -t 0 ]; then
	answer=
	read -r -p "Box 1 will open a terminal here as $login_user (sudo-capable). Continue? [Y/n] " answer || answer=n
	case "$answer" in '' | [Yy]*) ;; *) die "not confirmed, nothing was changed for $login_user" ;; esac
fi

# ---- the key files (root's) ----
[ ! -L "$NEO_SSH_DIR" ] || die "$NEO_SSH_DIR is a symbolic link; remove it and run the installer again"
install -d -m 0755 -o root -g root "$NEO_SSH_DIR"
if [ -n "${NEO_AGENT_KEY:-}" ]; then
	agent_put "$NEO_AGENT_KEYS" "$(neo_agent_keys_text)"
	agent_put "$NEO_TERMINAL_KEYS" "$(neo_terminal_keys_text)"
	# a new key pair of box 1 means the terminal is on again: the key kept aside by the switch (helper op box.terminal.set) is an old one
	rm -f "$NEO_TERMINAL_KEYS.off"
	log "box 1's keys are in $NEO_SSH_DIR"
else
	[ -s "$NEO_AGENT_KEYS" ] || die "$NEO_AGENT_KEYS is missing: pass --agent-keys FILE"
	# a run that only keeps the files: the terminal one may be missing (an older install), never the agent one
	[ -e "$NEO_TERMINAL_KEYS" ] || agent_put "$NEO_TERMINAL_KEYS" "$(NEO_AGENT_TERMINAL_KEY='' neo_terminal_keys_text)"
	log "box 1's keys in $NEO_SSH_DIR stay as they are"
fi

# ---- the forced command ----
install -d -m 0755 -o root -g root "$NEO_OPT/bin"
install -m 0755 -o root -g root "$HERE/bin/neo-agent" "$NEO_AGENT_BIN"

# ---- sshd: the drop-in, checked before sshd reloads, the old one back when sshd does not accept it ----
dropin_new="$NEO_AGENT_SSHD_DROPIN.new"
dropin_old="$NEO_AGENT_SSHD_DROPIN.old"
sshd_bin="$(command -v sshd || echo /usr/sbin/sshd)"
install -d -m 0755 -o root -g root "${NEO_AGENT_SSHD_DROPIN%/*}"
rm -f "$dropin_new" "$dropin_old"
install -m 0644 -o root -g root /dev/null "$dropin_new"
neo_agent_dropin_text "$login_user" >"$dropin_new"
if [ -f "$NEO_AGENT_SSHD_DROPIN" ] && cmp -s "$dropin_new" "$NEO_AGENT_SSHD_DROPIN"; then
	rm -f "$dropin_new"
	log "sshd drop-in $NEO_AGENT_SSHD_DROPIN: no change"
else
	had_dropin=0
	if [ -e "$NEO_AGENT_SSHD_DROPIN" ]; then
		had_dropin=1
		cp -p "$NEO_AGENT_SSHD_DROPIN" "$dropin_old"
	fi
	mv -f "$dropin_new" "$NEO_AGENT_SSHD_DROPIN"
	if ! sshd_problem="$("$sshd_bin" -t 2>&1)"; then
		if [ "$had_dropin" -eq 1 ]; then mv -f "$dropin_old" "$NEO_AGENT_SSHD_DROPIN"; else rm -f "$NEO_AGENT_SSHD_DROPIN"; fi
		die "sshd does not accept $NEO_AGENT_SSHD_DROPIN (the old file is back, sshd was not reloaded): $sshd_problem"
	fi
	rm -f "$dropin_old"
	systemctl reload ssh.service
	log "sshd drop-in $NEO_AGENT_SSHD_DROPIN is in place and sshd has reloaded"
fi

# What sshd now does for neo, from the address of box 1 (a file that sshd reads earlier could win over the drop-in: first value wins).
agent_from="${NEO_AGENT_FROM:-$(neo_agent_keys_installed_from)}"
agent_from="${agent_from%%,*}"
if [ -n "$agent_from" ]; then
	agent_sshd="$("$sshd_bin" -T -C "user=$NEO_USER,host=localhost,addr=$agent_from" 2>&1)" \
		|| die "could not read the sshd settings for $NEO_USER: $agent_sshd. $NEO_USER keeps its shell nologin."
	for want in "authorizedkeysfile $NEO_AGENT_KEYS" "forcecommand $NEO_AGENT_BIN" 'permittty no' 'passwordauthentication no' 'allowtcpforwarding no' 'pubkeyauthentication yes'; do
		grep -qxi "$want" <<<"$agent_sshd" \
			|| die "sshd does not apply \"$want\" to $NEO_USER (another sshd file is read before $NEO_AGENT_SSHD_DROPIN; check: sshd -T -C user=$NEO_USER,host=localhost,addr=$agent_from). $NEO_USER keeps its shell nologin."
	done
	if grep -Eqi '^(allowusers|allowgroups|denyusers|denygroups) ' <<<"$agent_sshd"; then
		warn "sshd limits who can log in (AllowUsers/AllowGroups/DenyUsers/DenyGroups): make sure $NEO_USER may log in from $agent_from"
	fi
fi

# ---- neo: the password stays locked, the shell is /bin/sh (only now: sshd applies the drop-in to neo) ----
[ "$(passwd -S "$NEO_USER" | awk '{ print $2 }')" = L ] || passwd -l "$NEO_USER" >/dev/null
if [ "$(getent passwd "$NEO_USER" | cut -d: -f7)" != /bin/sh ]; then
	usermod --shell /bin/sh "$NEO_USER"
fi

# ---- the login user, recorded like stage 60 does ----
env_set "$NEO_ENV_FILE" NEO_LOGIN_USER "$login_user"
chown root:"$NEO_USER" "$NEO_ENV_FILE"
chmod 0640 "$NEO_ENV_FILE"
install -D -m 0644 -o root -g root "$HERE/tmux.conf" "$NEO_TMUX_CONF"
log "worker role: box 1 reaches the agent as $NEO_USER and may open a terminal as $login_user"
