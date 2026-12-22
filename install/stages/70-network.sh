# shellcheck shell=bash disable=SC2034
# Stage 70: VMs on the LAN need a bridge br0 that takes over the host's NIC (and its MAC address). Moving the host's
# address can cut the installer off, so: a rollback timer is armed first, the change is applied by a detached unit,
# and it stays only if `sudo neo-net-confirm` is run from a NEW ssh session within --confirm-seconds. --yes does not
# skip this. Pure renderers (install/net/render-*.sh) produce the new configuration; tests compare them to fixtures.

net_lib=$NEO_NET_LIB
net_state=$NEO_NET_STATE

# nmcli prints yes/no, device states and more in the language of the system; this stage compares and saves such words (the
# autoconnect value goes into the backup and back into nmcli). It reads nmcli in C, like the scripts of install/net/ do.
net_nmcli() { LC_ALL=C nmcli "$@"; }

# Dies before anything changed: the owner can re-run with --skip-bridge and create br0 by hand.
net_unsupported() {
	die "unsupported network setup for $1 ($2). Re-run with --skip-bridge and create br0 yourself."
}

# An earlier change that is still waiting for its confirmation is not a finished bridge (stage 10 checks this too).
net_pending_guard

if [ "$SKIP_BRIDGE" -eq 1 ]; then
	log "bridge skipped (--skip-bridge): VMs use NAT only until br0 exists"
	return 0
fi

if [ -d /sys/class/net/br0/bridge ]; then
	log "br0 exists; left alone"
	env_set "$NEO_ENV_FILE" NEO_BRIDGE br0
	chown root:"$NEO_USER" "$NEO_ENV_FILE"
	chmod 0640 "$NEO_ENV_FILE"
	return 0
fi

# ---- which NIC ----
net_nic="$NIC_ARG"
if [ -z "$net_nic" ]; then
	net_nic="$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }')"
	[ -n "$net_nic" ] || net_unsupported "this host" "there is no default route to find the NIC from; pass --nic NAME"
fi
[[ "$net_nic" =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$ ]] || net_unsupported "$net_nic" "not a valid interface name"
sys="/sys/class/net/$net_nic"
[ -e "$sys" ] || net_unsupported "$net_nic" "no such interface"
[ "$net_nic" != lo ] || net_unsupported "$net_nic" "the loopback interface"
if [ -e "$sys/wireless" ] || [ -e "$sys/phy80211" ]; then net_unsupported "$net_nic" "a wireless interface cannot be bridged"; fi
if [ -e "$sys/bridge" ]; then net_unsupported "$net_nic" "it is a bridge already"; fi
if [ -e "$sys/bonding" ]; then net_unsupported "$net_nic" "it is a bond"; fi
if [ -e "/proc/net/vlan/$net_nic" ]; then net_unsupported "$net_nic" "it is a VLAN interface"; fi
if [ ! -e "$sys/device" ]; then
	# A virtual device is not a LAN NIC. The tests bridge a dummy device (ifupdown) or one end of a veth pair (NetworkManager,
	# which needs an ethernet device for a bridge port): only when --nic names one and the variable is set.
	if [ -n "$NIC_ARG" ] && [ "${NEO_NET_ALLOW_DUMMY:-}" = 1 ] && ip -d link show "$net_nic" | grep -qwE 'dummy|veth'; then
		log "bridging the virtual interface $net_nic (NEO_NET_ALLOW_DUMMY=1, tests only)"
	else
		net_unsupported "$net_nic" "a virtual device, not a physical NIC"
	fi
fi
net_mac="$(cat "$sys/address")"
[[ "$net_mac" =~ ^([0-9a-f]{2}:){5}[0-9a-f]{2}$ ]] || net_unsupported "$net_nic" "unreadable MAC address"

# ---- which network stack, and the new configuration ----
net_detect="$(bash "$HERE/net/detect.sh" "$net_nic")"
net_stack="${net_detect%%$'\n'*}"
net_reason=
[[ "$net_detect" != *$'\n'* ]] || net_reason="${net_detect#*$'\n'}"
[ "$net_stack" != unsupported ] || net_unsupported "$net_nic" "$net_reason"

net_work="$net_state/work"
install -d -m 0700 -o root -g root "$net_state"
rm -rf "$net_work"
install -d -m 0700 -o root -g root "$net_work"
net_new="$net_work/new"
net_profile=
net_uuid=
net_autoconnect=yes

case "$net_stack" in
ifupdown)
	# The renderer reads /etc/network/interfaces only. A file of /etc/network/interfaces.d (Debian's file sources them all) that
	# names the NIC would stay behind and configure the card, a bridge port by then: refused, with the file. A `source` of
	# another path is not followed.
	for net_src in /etc/network/interfaces.d/*; do
		[ -f "$net_src" ] || continue
		if awk -v nic="$net_nic" '$1 ~ /^(iface|auto|mapping|allow-[a-z-]+)$/ { for (i = 2; i <= NF; i++) if ($i == nic) found = 1 } END { exit !found }' "$net_src"; then
			net_unsupported "$net_nic" "$net_src configures $net_nic too; neod moves only what /etc/network/interfaces itself says (put the stanza there, or use --skip-bridge)"
		fi
	done
	if ! bash "$HERE/net/render-ifupdown.sh" "$net_nic" "$net_mac" </etc/network/interfaces >"$net_new" 2>"$net_work/error"; then
		net_unsupported "$net_nic" "$(tr '\n' ' ' <"$net_work/error")"
	fi
	if grep -Eq "^[[:space:]]*iface[[:space:]]+${net_nic}[[:space:]]+inet[[:space:]]+dhcp" /etc/network/interfaces; then
		warn "$net_nic uses DHCP: br0 takes the MAC $net_mac, so a DHCP reservation for that MAC keeps the address"
	fi
	if grep -Eq '^iface[[:space:]]+br0[[:space:]]+inet6[[:space:]]' "$net_new"; then
		log "$net_nic has an IPv6 stanza: it moves to br0 as well, and the card itself takes no IPv4 or IPv6 address"
		warn "the IPv6 addresses of $net_nic move to br0: an address built from the MAC stays the same, one built from the interface name or at random (stable-privacy, dhcpcd slaac private, privacy addresses) changes. Check DNS entries and router reservations for it"
	fi
	if [ "$(dpkg-query -W -f='${db:Status-Status}' bridge-utils 2>/dev/null || true)" != installed ]; then
		log "installing bridge-utils"
		export DEBIAN_FRONTEND=noninteractive
		apt-get update -qq
		apt-get install -y -qq --no-install-recommends bridge-utils
	fi
	;;
networkmanager)
	net_profile="$(net_nmcli -t -g GENERAL.CONNECTION device show "$net_nic")"
	[ -n "$net_profile" ] || net_unsupported "$net_nic" "NetworkManager has no connection profile for it"
	# From here on the profile is addressed by its UUID: a name can hold blanks or start with a dash.
	net_uuid="$(net_nmcli -t -g GENERAL.CON-UUID device show "$net_nic")"
	[[ "$net_uuid" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || net_unsupported "$net_nic" "NetworkManager reports no usable profile uuid for it"
	net_autoconnect="$(net_nmcli -t -g connection.autoconnect connection show uuid "$net_uuid")"
	[[ "$net_autoconnect" =~ ^(yes|no)$ ]] || net_autoconnect=yes
	# Nothing the bridge would not carry over may be dropped silently: refuse, with the commands that simplify the profile.
	net_nmcli -t connection show uuid "$net_uuid" >"$net_work/profile.txt"
	if ! bash "$HERE/net/check-nm-profile.sh" "$net_uuid" <"$net_work/profile.txt" >"$net_work/error" 2>&1; then
		net_unsupported "$net_nic" "$(tr '\n' ' ' <"$net_work/error")"
	fi
	net_method="$(net_nmcli -t -g ipv4.method connection show uuid "$net_uuid")"
	case "$net_method" in
	auto)
		warn "$net_nic uses DHCP: br0 takes the MAC $net_mac, so a DHCP reservation for that MAC keeps the address"
		bash "$HERE/net/render-nm.sh" "$net_nic" "$net_mac" auto >"$net_new"
		;;
	manual)
		net_addr="$(net_nmcli -t -g ipv4.addresses connection show uuid "$net_uuid")"
		net_addr="${net_addr%%,*}"
		net_gw="$(net_nmcli -t -g ipv4.gateway connection show uuid "$net_uuid")"
		net_dns="$(net_nmcli -t -g ipv4.dns connection show uuid "$net_uuid")"
		bash "$HERE/net/render-nm.sh" "$net_nic" "$net_mac" manual "$net_addr" "$net_gw" "$net_dns" >"$net_new" \
			|| net_unsupported "$net_nic" "its NetworkManager profile has a setting neod cannot copy"
		;;
	*) net_unsupported "$net_nic" "its NetworkManager profile uses ipv4.method $net_method" ;;
	esac
	;;
esac

# ---- the tools, the backup, the rollback timer, then the change ----
install -d -m 0755 -o root -g root /usr/local/lib/neo "$net_lib" /usr/local/sbin
install -m 0755 -o root -g root "$HERE/net/apply.sh" "$HERE/net/rollback.sh" "$HERE/net/br0-dhcp.sh" "$net_lib/"
install -m 0644 -o root -g root "$HERE/net/ifup-unit.sh" "$net_lib/"
install -m 0755 -o root -g root "$HERE/bin/neo-net-confirm" /usr/local/sbin/neo-net-confirm

# What the NIC had before anything changes: apply.sh asks br0 for an IPv4 address only when the NIC had one (an IPv6-only
# network has none to move).
net_had_ipv4=no
if [ -n "$(ip -4 -o addr show dev "$net_nic" scope global 2>/dev/null)" ]; then net_had_ipv4=yes; fi

# bridge-utils sets `addrgenmode none` on a port, and the mode stays when the NIC leaves the bridge: the rollback puts the
# mode back that the NIC has now (empty when `ip` does not say, or IPv6 is off in the kernel).
net_addrgenmode="$(ip -d -o link show dev "$net_nic" 2>/dev/null | sed -n 's/.* addrgenmode \([a-z_0-9]*\).*/\1/p' | head -n 1 || true)"
[[ "$net_addrgenmode" =~ ^(eui64|none|stable_secret|random)$ ]] || net_addrgenmode=

net_backup="$net_state/backup-$(date +%s)"
install -d -m 0700 -o root -g root "$net_backup"
{
	printf 'HAD_IPV4=%q\n' "$net_had_ipv4"
	printf 'CONFIRM_SECONDS=%q\n' "$CONFIRM_SECONDS"
	printf 'STACK=%q\n' "$net_stack"
	printf 'NIC=%q\n' "$net_nic"
	printf 'NIC_ADDRGENMODE=%q\n' "$net_addrgenmode"
	printf 'PROFILE=%q\n' "$net_profile"
	printf 'PROFILE_UUID=%q\n' "$net_uuid"
	printf 'PROFILE_AUTOCONNECT=%q\n' "$net_autoconnect"
} >"$net_backup/meta"
case "$net_stack" in
ifupdown) cp -p /etc/network/interfaces "$net_backup/interfaces" ;;
networkmanager) cp -p "$net_work/profile.txt" "$net_backup/profile.txt" ;;
esac

# The boot unit is the rollback that survives a power cycle during the confirmation window (the timer below does not).
if ! cmp -s "$HERE/units/neo-net-boot-rollback.service" "$NEO_NET_BOOT_UNIT"; then
	install -m 0644 -o root -g root "$HERE/units/neo-net-boot-rollback.service" "$NEO_NET_BOOT_UNIT"
	systemctl daemon-reload
fi
systemctl enable --quiet neo-net-boot-rollback.service

# The ssh session may end during the change: a first install must not lose its recovery code with it.
if declare -F show_recovery_code >/dev/null; then show_recovery_code; fi

systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer neo-net-apply.service 2>/dev/null || true
systemctl reset-failed neo-net-rollback.service neo-net-rollback-budget.service neo-net-apply.service 2>/dev/null || true
rm -rf /run/neo-net
install -d -m 0700 -o root -g root /run/neo-net

# The marker is what makes the change unconfirmed: line 1 the backup, line 2 the end of the window. It is written
# before the change and removed only by neo-net-confirm or a finished rollback (timer, apply failure, boot unit).
#
# The window of --confirm-seconds starts when br0 is up, not when the change starts: a slow DHCP lease must not use it up.
# Until then the timer covers the longest the apply unit may take (every step in it is bounded; net_apply_budget is more than
# its sum: four NetworkManager steps of 45 s and the 90 s wait for br0 at most), and apply.sh arms the whole window as
# neo-net-rollback the moment br0 is up, and only then stops this timer (neo-net-rollback-budget): never a moment without one.
net_apply_budget=300
printf '%s\n%s\n' "$net_backup" "$(($(date +%s) + CONFIRM_SECONDS + net_apply_budget))" >"$net_state/pending.new"
chmod 0600 "$net_state/pending.new"
mv -f "$net_state/pending.new" "$net_state/pending"

systemd-run --quiet --unit=neo-net-rollback-budget --on-active="$((CONFIRM_SECONDS + net_apply_budget))s" --timer-property=AccuracySec=1s \
	--collect "$net_lib/rollback.sh" "$net_backup"
systemd-run --quiet --unit=neo-net-apply --collect "$net_lib/apply.sh" "$net_stack" "$net_backup" "$net_new"

net_ip="$(primary_ip)"
cat <<EOF

##############################################################################
#  Network change applied. Within $CONFIRM_SECONDS s open a NEW ssh session to ${net_ip:-this host} and run:
#
#    sudo neo-net-confirm
#
#  The $CONFIRM_SECONDS s start when this installer says "br0 is up".
#  Without it the old configuration comes back (also after a reboot).
#  If this session ends first, confirm from the new one and then run install.sh
#  again to finish the installation.
##############################################################################

EOF

# Until br0 is up the rollback timer covers the apply budget as well; once it is up, the window starts over (apply.sh).
net_deadline=$((SECONDS + CONFIRM_SECONDS + net_apply_budget + 15))
net_up_said=0
net_gone_said=0
while [ "$SECONDS" -lt "$net_deadline" ]; do
	[ -e /run/neo-net/confirmed ] && break
	[ -e "$net_backup/rolled-back" ] && break
	# The message above comes before the change is finished (the ssh session may end during it). This line says when br0 is
	# really up; neo-net-confirm waits for that moment too.
	if [ "$net_up_said" -eq 0 ] && [ -e "$net_backup/applied" ]; then
		net_up_said=1
		net_deadline=$((SECONDS + CONFIRM_SECONDS + 15))
		log "br0 is up; run sudo neo-net-confirm from a new ssh session to keep it"
	elif [ "$net_up_said" -eq 0 ] && [ "$net_gone_said" -eq 0 ] && ! systemctl is-active --quiet neo-net-apply.service &&
		[ ! -e "$net_backup/applied" ] && [ ! -e "$net_backup/rolled-back" ]; then
		# The unit ended without a word: nothing proves br0 is up, and neo-net-confirm refuses. The timer puts the old
		# configuration back.
		net_gone_said=1
		warn "the network change ended without finishing; it cannot be confirmed. The old network configuration comes back when the rollback timer fires"
	fi
	sleep 1
done

if [ -e /run/neo-net/confirmed ]; then
	systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer 2>/dev/null || true
	log "br0 confirmed"
	env_set "$NEO_ENV_FILE" NEO_BRIDGE br0
	chown root:"$NEO_USER" "$NEO_ENV_FILE"
	chmod 0640 "$NEO_ENV_FILE"
	rm -rf "$net_work"
else
	# The timer restores the old configuration; wait for it to finish.
	for _ in $(seq 1 90); do
		[ -e "$net_backup/rolled-back" ] && break
		sleep 1
	done
	if [ ! -e "$net_backup/rolled-back" ]; then
		# The rollback ended without its word (it could not restore even through the files, or it is still running): the
		# old configuration is not known to be back, so nothing here says so. `pending` is still there when it failed: the
		# boot unit and the next install.sh run try again.
		net_why=
		if [ -e "$net_backup/apply-failed" ]; then net_why="$(tr '\n' ' ' <"$net_backup/apply-failed" 2>/dev/null || true)"; fi
		net_half=
		if [ -e "$net_backup/rollback-failed" ]; then net_half=" (a rollback began and has not finished: the network configuration may be half restored, and neo-net-confirm refuses the change)"; fi
		die "the network change was not confirmed${net_why:+ (applying br0 failed: $net_why)} and the old network configuration could not be restored yet${net_half}. It is restored at the next boot, or when install.sh runs again; see: journalctl -u neo-net-rollback -u neo-net-rollback-budget -u neo-net-apply"
	fi
	if [ -e "$net_backup/apply-failed" ]; then
		net_why="$(tr '\n' ' ' <"$net_backup/apply-failed" 2>/dev/null || true)"
		die "applying br0 failed${net_why:+ ($net_why)} and the old network configuration is back; see: journalctl -u neo-net-apply"
	fi
	die "the network change was not confirmed and has been rolled back"
fi
