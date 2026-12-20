# shellcheck shell=bash disable=SC2034
# Stage 79: the Network tab of the Activity app (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.2). It installs
# what the feature depends on and the three capture units; the feature itself is off until the owner switches it on in the
# panel (a unit starts only when neo connects to its socket).
#
#   packages   conntrack and tcpdump from Debian (stock binaries, fixed command lines in the units)
#   user       neo-flows, a system user without a shell: the capture units run as it, each with exactly one capability
#   modules    br_netfilter (so that bridged VM traffic is tracked) and nf_conntrack, loaded at boot and now
#   sysctl     bridge-nf-call-iptables/-ip6tables, nf_conntrack_acct (byte counters), nf_conntrack_timestamp, rmem_max
#              written to /etc/sysctl.d and applied through /proc/sys (the sysctl command may be missing)
#   units      neo-flows-{ct,ctdump,pcap}.socket and the @.service of each, and neo-flows-marks.service with its script
#              (connmarks that name the host service behind a flow; they never accept or drop)
#
# Skipped with --no-netflows. A host with --skip-bridge still gets the stage: br_netfilter is harmless without br0.
#
# The opt-out is remembered as NEO_NETFLOWS=off in /etc/neo/neo.env (root's file, like NEO_VM_ACCEL): an update from the
# browser derives its flags from the host (install/update/lib.sh) and a plain install.sh run has no flags at all, and without
# the marker either would install the part (and switch br_netfilter on) on a host whose owner left it out. A host without
# the marker (one that never saw this stage, like a host installed before this release) gets the stage. --netflows takes
# the opt-out back: it installs the part and removes the marker.

if [ "$NO_NETFLOWS" -eq 1 ]; then
	if [ -f "$NEO_ENV_FILE" ]; then
		env_set "$NEO_ENV_FILE" NEO_NETFLOWS off
	else
		warn "netflows: $NEO_ENV_FILE is missing, so the opt-out is not recorded and an update would install network flows"
	fi
	log "netflows: skipped (--no-netflows)"
	return 0
fi
if [ -f "$NEO_ENV_FILE" ] && [ "$(env_get "$NEO_ENV_FILE" NEO_NETFLOWS)" = off ]; then
	if [ "${NETFLOWS_FORCE:-0}" -ne 1 ]; then
		log "netflows: skipped (opted out earlier with --no-netflows; run install.sh with --netflows to install it)"
		return 0
	fi
	env_unset "$NEO_ENV_FILE" NEO_NETFLOWS
fi

flows_changed=0

# ---- packages ----
flows_packages=()
command -v conntrack >/dev/null 2>&1 || flows_packages+=(conntrack)
command -v tcpdump >/dev/null 2>&1 || flows_packages+=(tcpdump)
# The owner marks are iptables rules (stage 72 needs the iptables backend too).
command -v iptables >/dev/null 2>&1 || flows_packages+=(iptables)
if [ "${#flows_packages[@]}" -gt 0 ]; then
	log "installing ${flows_packages[*]} (network flows)"
	DEBIAN_FRONTEND=noninteractive apt-get update -qq
	DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${flows_packages[@]}"
	flows_changed=1
fi

# ---- the account of the capture units: no shell, no home ----
getent group "$NEO_FLOWS_USER" >/dev/null || groupadd --system "$NEO_FLOWS_USER"
if ! getent passwd "$NEO_FLOWS_USER" >/dev/null; then
	useradd --system --gid "$NEO_FLOWS_USER" --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$NEO_FLOWS_USER"
	flows_changed=1
fi

# ---- kernel modules, now and at boot ----
flows_modules_want=$'# Written by neo install (stage 79). The Network tab needs bridged VM traffic and every flow tracked by conntrack.\nbr_netfilter\nnf_conntrack\n'
if [ "$(cat "$NEO_FLOWS_MODULES" 2>/dev/null || true)" != "${flows_modules_want%$'\n'}" ]; then
	install -d -m 0755 -o root -g root "$(dirname "$NEO_FLOWS_MODULES")"
	printf '%s' "$flows_modules_want" >"$NEO_FLOWS_MODULES.tmp"
	chmod 0644 "$NEO_FLOWS_MODULES.tmp"
	mv -f "$NEO_FLOWS_MODULES.tmp" "$NEO_FLOWS_MODULES"
	flows_changed=1
fi
for flows_module in br_netfilter nf_conntrack; do
	modprobe -q "$flows_module" >/dev/null 2>&1 \
		|| warn "could not load the kernel module $flows_module now (this kernel may not have it); the Network tab says what is missing"
done

# ---- kernel settings: the file for boot, /proc/sys for now ----
flows_sysctl_want=$'# Written by neo install (stage 79). Bridged VM frames pass netfilter, so conntrack sees them; conntrack counts bytes and\n# stamps flows with their start and end; the buffer is the room conntrack -E gets for events before it loses some.\nnet.bridge.bridge-nf-call-iptables = 1\nnet.bridge.bridge-nf-call-ip6tables = 1\nnet.netfilter.nf_conntrack_acct = 1\nnet.netfilter.nf_conntrack_timestamp = 1\nnet.core.rmem_max = 8388608\n'
if [ "$(cat "$NEO_FLOWS_SYSCTL" 2>/dev/null || true)" != "${flows_sysctl_want%$'\n'}" ]; then
	install -d -m 0755 -o root -g root "$(dirname "$NEO_FLOWS_SYSCTL")"
	printf '%s' "$flows_sysctl_want" >"$NEO_FLOWS_SYSCTL.tmp"
	chmod 0644 "$NEO_FLOWS_SYSCTL.tmp"
	mv -f "$NEO_FLOWS_SYSCTL.tmp" "$NEO_FLOWS_SYSCTL"
	flows_changed=1
fi
# The sysctl command (procps) may be missing, so the values are written to /proc/sys directly. A key that is not there
# (the module is not loaded, or the container may not set it) is said and left; the file still applies at the next boot.
flows_proc_set() {
	local key="$1" value="$2" path
	path="$NEO_PROC_SYS/${key//.//}"
	if [ ! -e "$path" ]; then
		warn "$key does not exist here, so it was not set now; it applies at the next boot ($NEO_FLOWS_SYSCTL)"
		return 0
	fi
	if [ "$(cat "$path" 2>/dev/null || true)" = "$value" ]; then return 0; fi
	printf '%s\n' "$value" 2>/dev/null >"$path" \
		|| warn "could not set $key now; it applies at the next boot ($NEO_FLOWS_SYSCTL)"
}
flows_proc_set net.bridge.bridge-nf-call-iptables 1
flows_proc_set net.bridge.bridge-nf-call-ip6tables 1
flows_proc_set net.netfilter.nf_conntrack_acct 1
flows_proc_set net.netfilter.nf_conntrack_timestamp 1
# rmem_max is only ever raised.
if [ -e "$NEO_PROC_SYS/net/core/rmem_max" ] && [ "$(cat "$NEO_PROC_SYS/net/core/rmem_max" 2>/dev/null || echo 0)" -lt 8388608 ]; then
	flows_proc_set net.core.rmem_max 8388608
fi

# ---- the marks script and its settings, the units ----
install -d -m 0755 -o root -g root "$NEO_FLOWS_LIB"
if ! cmp -s "$HERE/net/neo-flows-marks.sh" "$NEO_FLOWS_LIB/neo-flows-marks.sh"; then
	install -m 0755 -o root -g root "$HERE/net/neo-flows-marks.sh" "$NEO_FLOWS_LIB/neo-flows-marks.sh"
	flows_changed=1
fi
flows_marks_env_new="$NEO_FLOWS_LIB/marks.env.new"
cat >"$flows_marks_env_new" <<EOF
# Written by neo's installer (stage 79); read by neo-flows-marks.sh. The accounts whose connections get a mark.
NEO_USER=$NEO_USER
CADDY_USER=$NEO_CADDY_USER
CLOUDFLARED_USER=$NEO_CLOUDFLARED_USER
DNS_USER=$NEO_DNS_USER
EOF
chmod 0644 "$flows_marks_env_new"
if ! cmp -s "$flows_marks_env_new" "$NEO_FLOWS_LIB/marks.env"; then
	mv -f "$flows_marks_env_new" "$NEO_FLOWS_LIB/marks.env"
	flows_changed=1
else
	rm -f "$flows_marks_env_new"
fi
for flows_unit in $NEO_FLOWS_UNITS; do
	if ! cmp -s "$HERE/units/$flows_unit" "$NEO_SYSTEMD_DIR/$flows_unit"; then
		install -m 0644 -o root -g root "$HERE/units/$flows_unit" "$NEO_SYSTEMD_DIR/$flows_unit"
		flows_changed=1
	fi
done
if [ "$flows_changed" -eq 1 ]; then
	systemctl daemon-reload
fi
systemctl enable --quiet neo-flows-ct.socket neo-flows-ctdump.socket neo-flows-pcap.socket neo-flows-marks.service
for flows_socket in neo-flows-ct.socket neo-flows-ctdump.socket neo-flows-pcap.socket; do
	if [ "$flows_changed" -eq 1 ] || ! systemctl is-active --quiet "$flows_socket"; then
		# A changed socket unit only applies after a restart of the socket.
		systemctl restart "$flows_socket"
	fi
done
if [ "$flows_changed" -eq 1 ] || ! systemctl is-active --quiet neo-flows-marks.service; then
	systemctl restart neo-flows-marks.service || warn "neo-flows-marks.service did not start; flows of host services show as 'host (other)' (systemctl status neo-flows-marks.service)"
fi
if [ "$flows_changed" -eq 0 ]; then
	log "netflows: no change"
else
	log "netflows: installed (off until switched on in the Activity app)"
fi
