# shellcheck shell=bash disable=SC2034
# Stage 75: the gateway host side (1b.2a). Caddy (built into the release with the Cloudflare DNS module) as the system
# service neo-caddy, the users and directories neo's gateway code writes into, and the polkit rule that lets neo restart
# exactly the gateway's units. Skipped with --skip-gateway (stage 76 is skipped with it).
#
# Caddy starts from the bootstrap config (the admin socket, no listener): it binds no TCP port until neo loads a
# configuration over the unix socket /run/neo-caddy/admin.sock (0660 neo-caddy:neo-caddy, directory 0750). neo is a member
# of the group neo-caddy and of no other group of the gateway; nobody else can reach the socket.
# The Cloudflare DNS token lives in /var/lib/neo-gateway/caddy/cf-dns-token (written by neo, read by Caddy).

# Refuses when something else already listens on port 80 or 443 on a wildcard address, the LAN address or the Tailscale
# address (D2: not expected on a freshly installed host). A running neo-caddy is ours and is not "something else".
gateway_refuse_taken_ports() {
	local ts_ip="" line local_addr port taken=()
	if systemctl is-active --quiet neo-caddy.service; then
		return 0
	fi
	if command -v tailscale >/dev/null 2>&1; then
		ts_ip="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
	fi
	local lan_ip
	lan_ip="$(primary_ip)"
	while IFS= read -r line; do
		local_addr="$(awk '{ print $4 }' <<<"$line")"
		port="${local_addr##*:}"
		local_addr="${local_addr%:*}"
		local_addr="${local_addr#[}"
		local_addr="${local_addr%]}"
		case "$port" in 80 | 443) ;; *) continue ;; esac
		case "$local_addr" in
		'*' | 0.0.0.0 | :: | "$lan_ip" | "$ts_ip") taken+=("$local_addr:$port") ;;
		esac
	done < <(ss -H -ltn 2>/dev/null || true)
	if [ "${#taken[@]}" -gt 0 ]; then
		die "port 80 or 443 is already in use (${taken[*]}); the gateway needs them on this host's LAN and Tailscale addresses. Stop what listens there (ss -ltnp), or install with --skip-gateway"
	fi
}

gateway_install() {
	local changed=0 restart_caddy=0 tmp

	gateway_refuse_taken_ports
	[ -f "$RELEASE_SRC/caddy/caddy" ] \
		|| die "this release has no Caddy ($RELEASE_SRC/caddy/caddy is missing); install with --skip-gateway or use a complete release"

	# ---- accounts: one per service, none with a shell or a home ----
	gateway_ensure_account "$NEO_CADDY_USER"
	gateway_ensure_account "$NEO_DNS_USER"
	# neo reaches the admin socket through the group. The running service only gets the group at its next start.
	if ! id -nG "$NEO_USER" | tr ' ' '\n' | grep -qx "$NEO_CADDY_USER"; then
		usermod -aG "$NEO_CADDY_USER" "$NEO_USER"
		NEO_RESTART=1
		changed=1
	fi

	# ---- directories (modes are set on every run) ----
	install -d -m 0700 -o "$NEO_CADDY_USER" -g "$NEO_CADDY_USER" "$NEO_CADDY_STATE"
	install -d -m 0755 -o root -g root "$NEO_GATEWAY_STATE"
	install -d -o "$NEO_USER" -g "$NEO_CADDY_USER" "$NEO_GATEWAY_STATE/caddy"
	chmod 2750 "$NEO_GATEWAY_STATE/caddy"
	install -d -o "$NEO_USER" -g "$NEO_DNS_USER" "$NEO_GATEWAY_STATE/dns"
	chmod 2750 "$NEO_GATEWAY_STATE/dns"
	# The VS Code sockets: neo's ssh forwards create them here (mode 0660, group neo-caddy through the setgid bit); Caddy connects to them.
	install -d -o "$NEO_USER" -g "$NEO_CADDY_USER" "$NEO_GATEWAY_STATE/vscode"
	chmod 2750 "$NEO_GATEWAY_STATE/vscode"
	install -d -m 0755 -o root -g root "$NEO_CADDY_DIR" /usr/share/neo

	# ---- the binary: replaced atomically, and only when it differs (a restart drops open connections) ----
	if ! cmp -s "$RELEASE_SRC/caddy/caddy" "$NEO_CADDY_BIN"; then
		tmp="$NEO_CADDY_DIR/.caddy.new"
		install -m 0755 -o root -g root "$RELEASE_SRC/caddy/caddy" "$tmp"
		mv -f "$tmp" "$NEO_CADDY_BIN"
		restart_caddy=1
		changed=1
		log "installed Caddy $("$NEO_CADDY_BIN" version 2>/dev/null | awk '{ print $1 }' || true)"
	fi

	# ---- a drop-in of the uninstaller (Caddy kept running from /usr/local/lib/neo-caddy): back to the binary above ----
	if [ -e "$NEO_SYSTEMD_DIR/neo-caddy.service.d/10-kept.conf" ]; then
		rm -f "$NEO_SYSTEMD_DIR/neo-caddy.service.d/10-kept.conf"
		rmdir "$NEO_SYSTEMD_DIR/neo-caddy.service.d" 2>/dev/null || true
		rm -rf "$NEO_CADDY_KEPT_DIR"
		systemctl daemon-reload
		restart_caddy=1
		changed=1
	fi

	# ---- bootstrap config and unit ----
	if ! cmp -s "$HERE/caddy/bootstrap.json" "$NEO_CADDY_BOOTSTRAP"; then
		install -m 0644 -o root -g root "$HERE/caddy/bootstrap.json" "$NEO_CADDY_BOOTSTRAP"
		changed=1
	fi
	if ! cmp -s "$HERE/units/neo-caddy.service" "$NEO_SYSTEMD_DIR/neo-caddy.service"; then
		install -m 0644 -o root -g root "$HERE/units/neo-caddy.service" "$NEO_SYSTEMD_DIR/neo-caddy.service"
		systemctl daemon-reload
		restart_caddy=1
		changed=1
		log "installed neo-caddy.service"
	fi

	# ---- polkit: neo may start, stop and restart the gateway's units ----
	if ! cmp -s "$HERE/polkit/51-neo-gateway.rules" "$NEO_GATEWAY_POLKIT_RULE"; then
		install -d -m 0755 -o root -g root /etc/polkit-1/rules.d
		install -m 0644 -o root -g root "$HERE/polkit/51-neo-gateway.rules" "$NEO_GATEWAY_POLKIT_RULE"
		systemctl restart polkit.service
		changed=1
		log "installed the polkit rule for the gateway's units"
	fi

	# ---- the service ----
	systemctl enable --quiet neo-caddy.service
	if ! systemctl is-active --quiet neo-caddy.service; then
		systemctl start neo-caddy.service
		changed=1
	elif [ "$restart_caddy" -eq 1 ]; then
		systemctl restart neo-caddy.service
	fi
	# Ready means the admin socket is there; neo's gateway service talks to it right after the start.
	local _
	for _ in $(seq 1 20); do
		[ -S "$NEO_CADDY_RUN/admin.sock" ] && break
		sleep 0.5
	done
	[ -S "$NEO_CADDY_RUN/admin.sock" ] || die "neo-caddy did not create $NEO_CADDY_RUN/admin.sock; see: journalctl -u neo-caddy"

	if [ "$changed" -eq 0 ]; then
		log "gateway: no change"
	fi
}

if [ "$SKIP_GATEWAY" -eq 1 ]; then
	log "gateway: skipped (--skip-gateway)"
else
	gateway_install
fi
