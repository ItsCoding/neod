# shellcheck shell=bash disable=SC2034
# Stage 77: cloudflared, the connector of the Cloudflare Tunnel (3.12). The pinned .deb from the release (its SHA-256 is
# checked against install/cloudflared.sha256 before dpkg sees it), the service account neo-cloudflared, the log directory,
# the directory neo writes the tunnel token into, the unit, and the polkit rule that lets neo restart the unit.
#
# The unit is enabled but runs only while the token file exists: neo writes it when the owner creates the tunnel in
# Settings > Cloudflare (a host that never publishes anything runs no cloudflared). Skipped with --no-cloudflared and with
# --skip-gateway (no gateway, no tunnel listener to point at).
#
# Anti-goal: uninstalling neo does not take published apps down. The uninstaller moves the token to a root-owned place and
# points the unit there with a drop-in; this stage takes the drop-in away again when neo is installed anew.

if [ "$NO_CLOUDFLARED" -eq 1 ] || [ "$SKIP_GATEWAY" -eq 1 ]; then
	# The tunnel's only target is the gateway's tunnel listener (Caddy, 127.0.0.1:8444), which --skip-gateway does not install.
	log "cloudflared skipped (--no-cloudflared or --skip-gateway)"
	return 0
fi

cloudflared_ensure_account() {
	getent group "$NEO_CLOUDFLARED_USER" >/dev/null || groupadd --system "$NEO_CLOUDFLARED_USER"
	if ! getent passwd "$NEO_CLOUDFLARED_USER" >/dev/null; then
		useradd --system --gid "$NEO_CLOUDFLARED_USER" --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$NEO_CLOUDFLARED_USER"
	fi
}

cloudflared_install() {
	local changed=0 arch deb file want have actual wanted_hash

	arch="$(dpkg --print-architecture)"
	file="cloudflared-linux-$arch.deb"
	deb="$RELEASE_SRC/cloudflared/$file"
	[ -f "$deb" ] || die "this release has no cloudflared for $arch ($deb is missing); install with --no-cloudflared or use a complete release"

	# ---- the package: only the pinned file, only when the version differs ----
	want="$(awk '$1 == "#" && $2 == "version" { print $3 }' "$HERE/cloudflared.sha256")"
	wanted_hash="$(awk -v f="$file" '$2 == f { print $1 }' "$HERE/cloudflared.sha256")"
	actual="$(sha256sum "$deb" | awk '{ print $1 }')"
	{ [ -n "$want" ] && [ -n "$wanted_hash" ] && [ "$actual" = "$wanted_hash" ]; } \
		|| die "SHA-256 of $file does not match install/cloudflared.sha256 (expected '$wanted_hash', got '$actual'); the release is damaged"
	have="$(dpkg-query -W -f='${Version}' cloudflared 2>/dev/null || true)"
	if [ "$have" != "$want" ]; then
		dpkg -i "$deb" >/dev/null
		changed=1
		log "installed cloudflared $want"
	fi
	# the package leaves a symlink in /usr/local/bin; the unit names /usr/bin/cloudflared
	[ -x /usr/bin/cloudflared ] || die "/usr/bin/cloudflared is missing after installing the package"

	# ---- the account: no shell, no home; neo joins its group to read the log (the running service gets it at its next start) ----
	cloudflared_ensure_account
	if ! id -nG "$NEO_USER" | tr ' ' '\n' | grep -qx "$NEO_CLOUDFLARED_USER"; then
		usermod -aG "$NEO_CLOUDFLARED_USER" "$NEO_USER"
		NEO_RESTART=1
		changed=1
	fi

	# ---- directories (modes are set on every run) ----
	install -d -m 0750 -o "$NEO_CLOUDFLARED_USER" -g "$NEO_CLOUDFLARED_USER" "$NEO_CLOUDFLARED_LOG_DIR"
	install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_CLOUDFLARED_DIR"
	if [ -e "$NEO_CLOUDFLARED_TOKEN" ]; then chmod 0600 "$NEO_CLOUDFLARED_TOKEN"; fi

	# ---- a drop-in of the uninstaller (cloudflared kept running from a root-owned token): back to neo's own directory ----
	if [ -e "$NEO_SYSTEMD_DIR/neo-cloudflared.service.d/10-kept.conf" ]; then
		if [ ! -e "$NEO_CLOUDFLARED_TOKEN" ] && [ -f "$NEO_CLOUDFLARED_KEPT_DIR/tunnel.token" ]; then
			install -m 0600 -o "$NEO_USER" -g "$NEO_USER" "$NEO_CLOUDFLARED_KEPT_DIR/tunnel.token" "$NEO_CLOUDFLARED_TOKEN"
		fi
		rm -f "$NEO_SYSTEMD_DIR/neo-cloudflared.service.d/10-kept.conf"
		rmdir "$NEO_SYSTEMD_DIR/neo-cloudflared.service.d" 2>/dev/null || true
		rm -rf "$NEO_CLOUDFLARED_KEPT_DIR"
		systemctl daemon-reload
		changed=1
	fi

	# ---- log rotation ----
	if ! command -v logrotate >/dev/null 2>&1; then
		apt-get install -y -qq --no-install-recommends logrotate
	fi
	if ! cmp -s "$HERE/logrotate/neo-cloudflared" "$NEO_CLOUDFLARED_LOGROTATE"; then
		install -d -m 0755 -o root -g root /etc/logrotate.d
		install -m 0644 -o root -g root "$HERE/logrotate/neo-cloudflared" "$NEO_CLOUDFLARED_LOGROTATE"
		changed=1
	fi

	# ---- polkit: the same rule file stage 75 installs (it lists this unit); a host installed with --skip-gateway needs it too ----
	if ! cmp -s "$HERE/polkit/51-neo-gateway.rules" "$NEO_GATEWAY_POLKIT_RULE"; then
		install -d -m 0755 -o root -g root /etc/polkit-1/rules.d
		install -m 0644 -o root -g root "$HERE/polkit/51-neo-gateway.rules" "$NEO_GATEWAY_POLKIT_RULE"
		systemctl restart polkit.service
		changed=1
		log "installed the polkit rule for the gateway's units"
	fi

	# ---- the unit: enabled always, started only when neo has written a token ----
	if ! cmp -s "$HERE/units/neo-cloudflared.service" "$NEO_CLOUDFLARED_UNIT"; then
		install -m 0644 -o root -g root "$HERE/units/neo-cloudflared.service" "$NEO_CLOUDFLARED_UNIT"
		systemctl daemon-reload
		changed=1
		log "installed neo-cloudflared.service"
		# a changed unit file is picked up by a running service at its next start only
		if systemctl is-active --quiet neo-cloudflared.service; then systemctl restart neo-cloudflared.service; fi
	fi
	systemctl enable --quiet neo-cloudflared.service
	if [ -e "$NEO_CLOUDFLARED_TOKEN" ] && ! systemctl is-active --quiet neo-cloudflared.service; then
		systemctl start neo-cloudflared.service || warn "neo-cloudflared did not start; see: journalctl -u neo-cloudflared"
		changed=1
	fi

	if [ "$changed" -eq 0 ]; then
		log "cloudflared: no change"
	fi
}

cloudflared_install
