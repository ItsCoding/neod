# shellcheck shell=bash disable=SC2034
# Stage 76: the private DNS units of the gateway (1b.3a): dnsmasq as the system user neo-dns, one unit per instance (the
# Tailscale address, and the LAN address for LAN mode). Part of the gateway slice: skipped with --skip-gateway.
#
# The units are enabled but start only while neo has written their configuration (ConditionPathExists): neo writes
# /var/lib/neo-gateway/dns/<ts|lan>.conf when the owner switches an instance on, removes it when they switch it off, and
# asks systemd (polkit rule 51, exactly these unit names) to start, stop or restart the unit. The stage never starts one.
# The dnsmasq binary is the one libvirt already needs (package dnsmasq-base); the package "dnsmasq" with its own service
# on port 53 is not installed.

dns_install() {
	local changed=0 unit

	if [ ! -x /usr/sbin/dnsmasq ]; then
		apt-get update -qq
		apt-get install -y -qq --no-install-recommends dnsmasq-base
		changed=1
	fi

	for unit in neo-dns-ts neo-dns-lan; do
		if ! cmp -s "$HERE/units/$unit.service" "$NEO_SYSTEMD_DIR/$unit.service"; then
			install -m 0644 -o root -g root "$HERE/units/$unit.service" "$NEO_SYSTEMD_DIR/$unit.service"
			changed=1
			log "installed $unit.service"
		fi
	done
	if [ "$changed" -eq 1 ]; then
		systemctl daemon-reload
	fi
	systemctl enable --quiet neo-dns-ts.service neo-dns-lan.service
	# An instance that runs now runs the old unit: start it again with the new one.
	for unit in neo-dns-ts neo-dns-lan; do
		if [ "$changed" -eq 1 ] && systemctl is-active --quiet "$unit.service"; then
			systemctl restart "$unit.service"
		fi
	done

	if [ "$changed" -eq 0 ]; then
		log "dns: no change"
	fi
}

if [ "$SKIP_GATEWAY" -eq 1 ]; then
	log "dns: skipped (--skip-gateway)"
else
	dns_install
fi
