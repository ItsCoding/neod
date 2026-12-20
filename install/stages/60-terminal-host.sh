# shellcheck shell=bash disable=SC2034
# Stage 60: what the terminal needs from the host: tmux, sshd, the key neo logs in with, and neo's tmux config.
# The private key lives encrypted in the database. Only this stage touches the login user's authorized_keys, so the neo
# service (ProtectHome=yes) never needs to read /home. It does that as the login user, never as root: root does not open,
# chown or chmod a path inside a home directory that the user can swap for a symlink.

# BEGIN authkeys (the same text is in uninstall.sh; a test compares the two)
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

# Rewrites ~user/.ssh/authorized_keys as that user: every line except neo's, then LINE (nothing when LINE is empty).
set_neo_key() {
	local user="$1" line="$2" home
	home="$(getent passwd "$user" | cut -d: -f6)"
	printf '%s\n' "$line" | setsid --wait runuser -u "$user" -- bash -c "$NEO_AUTHKEYS_SCRIPT" bash "$NEO_KEY_COMMENT" "$home" >/dev/null \
		|| die "could not update $home/.ssh/authorized_keys as $user (see above)"
}

# The login user: --login-user, else the one from the last install, else the first regular user (uid 1000 and up).
previous_user="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)"
login_user="${LOGIN_USER:-$previous_user}"
if [ -z "$login_user" ]; then
	login_user="$(getent passwd | awk -F: '$3 >= 1000 && $3 < 60000 && (min == "" || $3 < min) { min = $3; name = $1 } END { print name }')"
	[ -n "$login_user" ] || die "no regular user (uid 1000 or higher) to log in as; create one or pass --login-user NAME"
fi
[[ "$login_user" =~ ^[a-z_][a-z0-9_.-]*$ ]] || die "not a valid login user name: $login_user"
entry="$(getent passwd "$login_user")" || die "the login user does not exist: $login_user"
IFS=: read -r _ _ login_uid _ _ _ login_shell <<<"$entry"
{ [ "$login_uid" -ge 1000 ] && [ "$login_uid" -lt 60000 ]; } || die "the login user must be a regular account (uid 1000-59999): $login_user"
case "$login_shell" in */nologin | */false) die "the login user has no shell: $login_user" ;; esac

# An account that was not the login user before: ask first (on a terminal, without --yes). The account may have sudo.
if [ "$login_user" != "$previous_user" ] && [ "$ASSUME_YES" -ne 1 ] && [ -t 0 ]; then
	answer=
	read -r -p "neod will log in over ssh as $login_user (sudo-capable). Continue? [Y/n] " answer || answer=n
	case "$answer" in '' | [Yy]*) ;; *) die "not confirmed, nothing was changed for $login_user" ;; esac
fi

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

# Creates the default key if there is none (sealed with secret.key). The public key is the first line it prints.
keygen_output="$("$NEO_BIN" keygen --default)"
public_key="${keygen_output%%$'\n'*}"
# Only the key type and the key itself are used: neo's line always carries the marker as its comment, whatever the key's own comment is.
key_pattern='^(ssh-ed25519 [A-Za-z0-9+/]+=*)( .*)?$'
[[ "$public_key" =~ $key_pattern ]] || die "neo keygen --default did not print an ssh-ed25519 public key"
key_line="$NEO_KEY_OPTIONS ${BASH_REMATCH[1]} $NEO_KEY_COMMENT"

# A different login user than before: its neo line goes, so no old account keeps a way in.
if [ -n "$previous_user" ] && [ "$previous_user" != "$login_user" ] && getent passwd "$previous_user" >/dev/null; then
	set_neo_key "$previous_user" ""
fi
set_neo_key "$login_user" "$key_line"
env_set "$NEO_ENV_FILE" NEO_LOGIN_USER "$login_user"
chown root:"$NEO_USER" "$NEO_ENV_FILE"
chmod 0640 "$NEO_ENV_FILE"

# Can sshd use that file for this login? A warning only: the host's sshd settings are the owner's.
sshd_bin="$(command -v sshd || echo /usr/sbin/sshd)"
if sshd_settings="$("$sshd_bin" -T -C "user=$login_user,host=localhost,addr=127.0.0.1" 2>&1)"; then
	if ! grep -qxi 'pubkeyauthentication yes' <<<"$sshd_settings"; then
		warn "sshd has PubkeyAuthentication off for $login_user: neod cannot log in until it is on (check: sshd -T -C user=$login_user,host=localhost,addr=127.0.0.1)"
	fi
	if ! grep -Eqi '^authorizedkeysfile( .*)? (%h/)?\.ssh/authorized_keys( |$)' <<<"$sshd_settings"; then
		warn "sshd does not read ~/.ssh/authorized_keys (AuthorizedKeysFile): neod cannot log in as $login_user until it does"
	fi
	# neo's key may forward (port-forwarding); sshd must too, or "Open in VS Code" cannot reach its server.
	if grep -Eqi '^(disableforwarding yes|allowstreamlocalforwarding (no|remote))$' <<<"$sshd_settings"; then
		warn "sshd refuses stream-local forwarding for $login_user (DisableForwarding / AllowStreamLocalForwarding): Open in VS Code cannot work until it allows it (check: sshd -T -C user=$login_user,host=localhost,addr=127.0.0.1)"
	fi
	if grep -Eqi '^(allowusers|allowgroups|denyusers|denygroups) ' <<<"$sshd_settings"; then
		warn "sshd limits who can log in (AllowUsers/AllowGroups/DenyUsers/DenyGroups): make sure $login_user may log in from 127.0.0.1"
	fi
else
	warn "could not check the sshd settings for $login_user: $sshd_settings"
fi

install -D -m 0644 -o root -g root "$HERE/tmux.conf" "$NEO_TMUX_CONF"
log "neod logs in as $login_user with the key ${keygen_output#*$'\n'}"
