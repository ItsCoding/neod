# shellcheck shell=bash disable=SC2034
# Stage 62: Tailscale (1b.1). Installs the package from Tailscale's own apt source and starts tailscaled. It never runs
# `tailscale up` and never sets `--operator`: logging in changes the owner's tailnet, so the owner does that once
# (`sudo tailscale up`). A host that already has tailscale is adopted untouched (package, login, settings).
# The apt keyring is pinned by SHA-256 (install/tailscale/tailscale-archive-keyring.gpg.sha256), checked before it is
# put in place and before any apt call; the source file limits that key to the Tailscale repository (signed-by).
# Also sets net.ipv4/ipv6.ip_nonlocal_bind=1: the gateway's Caddy and the private DNS bind the Tailscale address,
# which does not exist yet while they start at boot (spec 4.8).

NEO_TS_KEYRING=/usr/share/keyrings/tailscale-archive-keyring.gpg
NEO_TS_LIST=/etc/apt/sources.list.d/tailscale.list
NEO_TS_KEYRING_URL=https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg
NEO_TS_SYSCTL=/etc/sysctl.d/60-neo.conf

ts_changed=0

tailscale_install() {
	local want have tmpdir
	want="$(awk '$2 == "tailscale-archive-keyring.gpg" { print $1 }' "$HERE/tailscale/tailscale-archive-keyring.gpg.sha256")"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "install/tailscale/tailscale-archive-keyring.gpg.sha256 has no hash for the Tailscale keyring"
	# A fresh directory under a root-only parent (no other user can plant a symlink or win a race).
	install -d -m 0700 -o root -g root /var/cache/neo-install
	rm -rf /var/cache/neo-install/tailscale.*
	tmpdir="$(mktemp -d /var/cache/neo-install/tailscale.XXXXXX)"
	if ! curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --max-time 120 -o "$tmpdir/keyring.gpg" "$NEO_TS_KEYRING_URL"; then
		rm -rf "$tmpdir"
		die "could not download $NEO_TS_KEYRING_URL (re-run, or pass --no-tailscale)"
	fi
	have="$(sha256sum "$tmpdir/keyring.gpg" | awk '{ print $1 }')"
	if [ "$have" != "$want" ]; then
		rm -rf "$tmpdir"
		die "the Tailscale apt keyring does not match its pinned SHA-256 (got $have, want $want); nothing was installed and apt was not run"
	fi
	install -d -m 0755 -o root -g root /usr/share/keyrings
	install -m 0644 -o root -g root "$tmpdir/keyring.gpg" "$NEO_TS_KEYRING"
	rm -rf "$tmpdir"
	printf '%s\n' "deb [signed-by=$NEO_TS_KEYRING] https://pkgs.tailscale.com/stable/debian trixie main" >"$NEO_TS_LIST.tmp"
	chmod 0644 "$NEO_TS_LIST.tmp"
	mv -f "$NEO_TS_LIST.tmp" "$NEO_TS_LIST"
	log "installing tailscale from pkgs.tailscale.com"
	export DEBIAN_FRONTEND=noninteractive
	apt-get update -qq
	apt-get install -y -qq --no-install-recommends tailscale
	ts_changed=1
}

# ---- the package ----
if [ "$NO_TAILSCALE" -eq 1 ]; then
	log "tailscale: skipped (--no-tailscale)"
elif command -v tailscale >/dev/null 2>&1; then
	log "tailscale: already installed, left as it is"
else
	tailscale_install
fi

# ---- the daemon (only when the package is there) ----
if [ "$NO_TAILSCALE" -eq 0 ] && command -v tailscale >/dev/null 2>&1; then
	if ! systemctl is-active --quiet tailscaled.service || ! systemctl is-enabled --quiet tailscaled.service; then
		systemctl enable --now --quiet tailscaled.service
		ts_changed=1
	fi
fi

# ---- non-local bind, so services can listen on the Tailscale address before it exists ----
if [ "$NO_TAILSCALE" -eq 0 ]; then
	ts_sysctl_want=$'# Written by neo install (stage 62). Lets Caddy and the private DNS bind the Tailscale address at boot.\nnet.ipv4.ip_nonlocal_bind = 1\nnet.ipv6.ip_nonlocal_bind = 1\n'
	if [ "$(cat "$NEO_TS_SYSCTL" 2>/dev/null || true)" != "${ts_sysctl_want%$'\n'}" ]; then
		install -d -m 0755 -o root -g root /etc/sysctl.d
		printf '%s' "$ts_sysctl_want" >"$NEO_TS_SYSCTL.tmp"
		chmod 0644 "$NEO_TS_SYSCTL.tmp"
		mv -f "$NEO_TS_SYSCTL.tmp" "$NEO_TS_SYSCTL"
		ts_changed=1
	fi
	# Applied now as well as at boot. A container without the right to set it only warns; the file is still there.
	sysctl -q -w net.ipv4.ip_nonlocal_bind=1 net.ipv6.ip_nonlocal_bind=1 >/dev/null 2>&1 \
		|| warn "could not set ip_nonlocal_bind now; it applies at the next boot ($NEO_TS_SYSCTL)"

	# Tell the owner what is left to do; never do it for them.
	if command -v tailscale >/dev/null 2>&1; then
		ts_backend="$(tailscale status --json 2>/dev/null | sed -n 's/^[[:space:]]*"BackendState":[[:space:]]*"\([A-Za-z]*\)".*/\1/p' | head -n 1 || true)"
		if [ "$ts_backend" != Running ]; then
			log "Log in to Tailscale: sudo tailscale up"
		fi
	fi
fi

if [ "$ts_changed" -eq 0 ]; then
	log "tailscale: no change"
fi
