#!/usr/bin/env bash
# neo's Docker firewall (spec 4.8, D12): a chain NEO-DOCKER that DOCKER-USER jumps to as its first rule.
#   neo-docker-firewall.sh apply     (re)build the chain and put the jump first; safe to run again
#   neo-docker-firewall.sh remove    take the jump and the chain away again (by hand; the unit does not run it on stop)
# Runs as root from neo-docker-firewall.service (neo-server has no CAP_NET_ADMIN and never edits firewall rules).
# Settings come from /usr/local/lib/neo/docker/firewall.env (next to this script, so that it outlives an uninstall of neo
# like the unit does), written by install stage 72:
#   LAN_IF       the interface that reaches the LAN (br0 when neo made the bridge, else the default-route device)
#   POOLS        informational: the networks the installer expects containers in (the rules do not use them)
#   LAN_ALLOWED  the pool of the stacks that may reach the LAN (CIDR)
#   PRIVATE_DST  the destinations containers may not reach (space separated CIDRs)
#   PRIVATE_DST6 the same for IPv6 (optional, default fc00::/7 fe80::/10); the on-link prefixes of LAN_IF are added
#
# Why the rules exist. When Docker switches IP forwarding on itself it also sets the FORWARD policy to DROP (it leaves
# the policy alone when forwarding was already on, e.g. started by libvirt first; the order is not under neo's
# control). A DROP policy also drops what bridged VMs (br0 to br0) and libvirt's NAT network (virbr0) forwarded
# before; libvirt 11 keeps its own nftables table, which does not save traffic that the `ip filter` FORWARD chain
# drops. The first rules accept exactly that traffic. The rest keeps
# containers off the LAN and off the tailnet unless their stack is in the LAN pool (DNS stays reachable).
#
# The container rules are keyed on the INTERFACES Docker makes (docker0, br-<id> for every user-defined network, and
# neo-proxy), never on the address ranges of the networks: a subnet the compose file chose, an owner's own
# default-address-pools or an IPv6 network all leave through one of these bridges. A network that names its bridge
# (com.docker.network.bridge.name) or uses macvlan escapes them; the compose policy flags both (network_driver).
# Order matters: accept VMs, let replies and established flows pass (RETURN: Docker's own rules take over), let the
# LAN pool through, then the per-bridge drops, then RETURN for everything else (Docker decides).
# The unit runs BEFORE docker.service and creates DOCKER-USER if Docker has not yet: the rules are in place when
# Docker restarts containers that have a restart policy.
set -euo pipefail

ENV_FILE="${NEO_DOCKER_FW_ENV:-/usr/local/lib/neo/docker/firewall.env}"
CHAIN=NEO-DOCKER
# The interface names neo and libvirt use for the VM bridge and the NAT network.
BRIDGE_IF=br0
NAT_IF=virbr0
# The bridges containers sit on (iptables wildcard: br-+ is every br-<id>) and the interface of the tailnet.
CONTAINER_IFS="docker0 br-+ neo-proxy"
TAILNET_IF=tailscale0

log() { printf 'neo-docker-firewall: %s\n' "$*"; }
die() {
	printf 'neo-docker-firewall: %s\n' "$*" >&2
	exit 1
}

cidr_ok() { [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]]; }
cidr6_ok() { [[ "$1" =~ ^[0-9A-Fa-f:]+/[0-9]{1,3}$ ]]; }

load_env() {
	local LAN_IF='' POOLS='' LAN_ALLOWED='' PRIVATE_DST='' PRIVATE_DST6='fc00::/7 fe80::/10' item
	[ -f "$ENV_FILE" ] || die "$ENV_FILE is missing (run the neod installer again)"
	# shellcheck source=/dev/null
	. "$ENV_FILE"
	[[ "$LAN_IF" =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$ ]] || die "LAN_IF in $ENV_FILE is not an interface name: '$LAN_IF'"
	for item in $POOLS $LAN_ALLOWED $PRIVATE_DST; do
		cidr_ok "$item" || die "'$item' in $ENV_FILE is not an IPv4 network"
	done
	for item in $PRIVATE_DST6; do
		cidr6_ok "$item" || die "'$item' in $ENV_FILE is not an IPv6 network"
	done
	[ -n "$LAN_ALLOWED" ] || die "LAN_ALLOWED in $ENV_FILE is empty"
	[ -n "$PRIVATE_DST" ] || die "PRIVATE_DST in $ENV_FILE is empty"
	FW_LAN_IF=$LAN_IF
	FW_LAN_ALLOWED=$LAN_ALLOWED
	FW_PRIVATE_DST=$PRIVATE_DST
	FW_PRIVATE_DST6=$PRIVATE_DST6
}

# The global IPv6 prefixes that are on-link on the LAN interface (best effort, as they are at apply time).
lan_prefixes6() {
	local prefix
	command -v ip >/dev/null || return 0
	ip -6 route show dev "$FW_LAN_IF" 2>/dev/null | while read -r prefix _; do
		cidr6_ok "$prefix" || continue
		case "$prefix" in fe80:* | fc* | fd*) continue ;; esac
		echo "$prefix"
	done
}

# The container rules of one address family. $1 is the destinations that containers may not reach through any
# interface that is not a Docker bridge (the LAN interface, a second NIC, a VPN, ...). iptables takes one `-o` per rule, so
# "towards another Docker bridge" is a RETURN rule per pair (Docker's own isolation decides there) and the drops follow.
container_rules() {
	local dsts="$1" iface dst out_if
	for iface in $CONTAINER_IFS; do
		echo "-A $CHAIN -i $iface -p udp --dport 53 -j RETURN"
		echo "-A $CHAIN -i $iface -p tcp --dport 53 -j RETURN"
		for out_if in $CONTAINER_IFS; do
			echo "-A $CHAIN -i $iface -o $out_if -j RETURN"
		done
		for dst in $dsts; do
			echo "-A $CHAIN -i $iface -d $dst -j DROP"
		done
		echo "-A $CHAIN -i $iface -o $TAILNET_IF -j DROP"
		echo "-A $CHAIN -i $iface -o $NAT_IF -j DROP"
	done
}

# The rules of the filter table that belong to NEO-DOCKER, in iptables-restore syntax.
rules_v4() {
	local iface
	echo "*filter"
	echo ":$CHAIN - [0:0]"
	# (1) bridged VMs and the LAN share br0; the added rule is unconditional because br0 may appear after this unit ran
	echo "-A $CHAIN -i $BRIDGE_IF -o $BRIDGE_IF -j ACCEPT"
	# (2) libvirt's NAT network: out from the VMs (not into a Docker network: Docker's own rules decide that), and replies back in
	for iface in $CONTAINER_IFS; do
		echo "-A $CHAIN -i $NAT_IF -o $iface -j RETURN"
	done
	echo "-A $CHAIN -i $NAT_IF -j ACCEPT"
	echo "-A $CHAIN -o $NAT_IF -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
	# (3) established flows go on to Docker's own rules
	echo "-A $CHAIN -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN"
	# (4) the stacks that may reach the LAN
	echo "-A $CHAIN -s $FW_LAN_ALLOWED -j RETURN"
	# (5) every other container: DNS yes; the LAN, the tailnet and the VMs' NAT network no
	container_rules "$FW_PRIVATE_DST"
	# (6)
	echo "-A $CHAIN -j RETURN"
	echo "COMMIT"
}

# Docker's IPv6 is off by default but a compose network or the owner's daemon.json can turn it on: the same rules
# for the private IPv6 ranges (ULA, link local) and the prefixes of the LAN.
rules_v6() {
	local iface prefixes
	prefixes="$(lan_prefixes6 | tr '\n' ' ')"
	echo "*filter"
	echo ":$CHAIN - [0:0]"
	echo "-A $CHAIN -i $BRIDGE_IF -o $BRIDGE_IF -j ACCEPT"
	for iface in $CONTAINER_IFS; do
		echo "-A $CHAIN -i $NAT_IF -o $iface -j RETURN"
	done
	echo "-A $CHAIN -i $NAT_IF -j ACCEPT"
	echo "-A $CHAIN -o $NAT_IF -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
	echo "-A $CHAIN -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN"
	container_rules "$FW_PRIVATE_DST6 $prefixes"
	echo "-A $CHAIN -j RETURN"
	echo "COMMIT"
}

# Whether the jump is the first rule of DOCKER-USER, and the only one.
jump_is_first() {
	local ipt="$1" rules count
	rules="$("$ipt" -S DOCKER-USER)"
	count="$(grep -c -- "-j $CHAIN\$" <<<"$rules" || true)"
	[ "$count" = 1 ] && [ "$(grep -- '^-A DOCKER-USER' <<<"$rules" | head -n 1)" = "-A DOCKER-USER -j $CHAIN" ]
}

apply_one() {
	local ipt="$1" restore="$2" family="$3" rules="$4"
	if ! command -v "$ipt" >/dev/null; then
		# Without IPv4 rules the containers are not fenced: say so and fail, so the unit and the installer do not report rules
		# that are not there. A host without ip6tables simply has no IPv6 firewall to put them in.
		[ "$family" = ipv6 ] || die "$family: $ipt is not installed (apt-get install iptables), so no rules were applied"
		log "$ipt is not installed, skipping $family"
		return 0
	fi
	if ! "$ipt" -S >/dev/null 2>&1; then
		if [ "$family" = ipv6 ]; then
			log "$family: $ipt cannot list rules here (no IPv6 firewall in this kernel?), skipping"
			return 0
		fi
		die "$family: $ipt cannot list rules"
	fi
	# Docker creates DOCKER-USER when it starts and keeps what is in it. Creating it first puts the rules in place before
	# Docker restarts any container (the unit runs before docker.service).
	"$ipt" -N DOCKER-USER 2>/dev/null || true
	# The chain must exist before the restore: a declaration of an existing chain flushes it and fills it in one step.
	"$ipt" -N "$CHAIN" 2>/dev/null || true
	"$rules" | "$restore" --noflush
	if ! jump_is_first "$ipt"; then
		while "$ipt" -D DOCKER-USER -j "$CHAIN" 2>/dev/null; do :; done
		"$ipt" -I DOCKER-USER 1 -j "$CHAIN"
	fi
	log "$family: $CHAIN is in place ($(( $("$ipt" -S "$CHAIN" | wc -l) - 1 )) rules)"
}

remove_one() {
	local ipt="$1"
	command -v "$ipt" >/dev/null || return 0
	while "$ipt" -D DOCKER-USER -j "$CHAIN" 2>/dev/null; do :; done
	"$ipt" -F "$CHAIN" 2>/dev/null || true
	"$ipt" -X "$CHAIN" 2>/dev/null || true
}

[ "$(id -u)" -eq 0 ] || die "run as root"
case "${1:-}" in
apply)
	load_env
	apply_one iptables iptables-restore ipv4 rules_v4
	apply_one ip6tables ip6tables-restore ipv6 rules_v6
	;;
remove)
	remove_one iptables
	remove_one ip6tables
	log "removed"
	;;
*)
	echo "usage: neo-docker-firewall.sh apply|remove" >&2
	exit 2
	;;
esac
