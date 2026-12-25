# shellcheck shell=bash disable=SC2034
# Stage 74: the public sign-in for apps (feature app-login.provider).
#   neo-signin-public.service  the only part of the sign-in that faces the internet, a DynamicUser with no file, no secret and no
#                              IP address, asking neo over /run/neo-signin/api.sock. It is not enabled: a connection starts it
#   neo-signin-public.socket   the socket Caddy dials (/run/neo-signin-public.sock, owner neo-caddy, mode 0600)
# Both are installed with the feature off too: without a public name nothing connects to the socket, so nothing is started.
# The socket is enabled here and started by stage 90, once neo answers.

# The group and the runtime folder (stage 50 did this before neo.service was installed; again here, cheap).
ensure_signin_runtime_folder

# The owner of the socket Caddy dials: the socket unit cannot start without this user.
gateway_ensure_account "$NEO_CADDY_USER"

signin_changed=0
for unit in neo-signin-public.service neo-signin-public.socket; do
	if ! cmp -s "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"; then
		install -m 0644 -o root -g root "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"
		signin_changed=1
	fi
done
if [ "$signin_changed" -eq 1 ]; then
	systemctl daemon-reload
	log "installed the sign-in services"
fi
systemctl enable --quiet neo-signin-public.socket
# A running service takes a changed unit after a restart; the socket applies its owner and mode only when systemd makes it, which
# stops the service (it needs the socket). Neither is started when it was not running.
if [ "$signin_changed" -eq 1 ]; then
	signin_active=0
	if systemctl is-active --quiet neo-signin-public.service; then
		signin_active=1
	fi
	if systemctl is-active --quiet neo-signin-public.socket; then
		systemctl try-restart --no-block neo-signin-public.socket
	fi
	if [ "$signin_active" -eq 1 ]; then
		systemctl restart --no-block neo-signin-public.service
	fi
else
	log "sign-in: no change"
fi
