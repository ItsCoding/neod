#!/usr/bin/env bash
# neo's owner marks for the Network tab (spec 3.3): a chain NEO-FLOWS-MARK in the mangle table that OUTPUT jumps to once.
#   neo-flows-marks.sh apply     (re)build the chain and the jump; safe to run again
#   neo-flows-marks.sh remove    take the jump and the chain away
# Runs as root from neo-flows-marks.service. The rules only SET connection marks: they never accept, drop or change a
# packet, so a mistake here cannot cut traffic. The mark is in every conntrack event and dump, and tells the Network tab
# which host service a flow belongs to (a reply of an inbound connection passes OUTPUT too, so inbound flows get it).
# The mask is 0xffff: Tailscale marks packets with 0xff0000, and --set-xmark with this mask leaves those bits alone.
# The ids are constants shared with packages/shared/src/netflows.ts (FLOW_MARKS); a test compares the two.
# A rule whose user or unit does not exist on this host is left out. A unit rule holds the unit's control group, so
# neo-flows-marks.service is PartOf those units: when one restarts, the rules are applied again.
# User names come from /usr/local/lib/neo/flows/marks.env (written by install stage 79, from install/lib.sh).
set -euo pipefail

ENV_FILE="${NEO_FLOWS_MARKS_ENV:-/usr/local/lib/neo/flows/marks.env}"
CGROUP_ROOT="${NEO_FLOWS_CGROUP_ROOT:-/sys/fs/cgroup}"
CHAIN=NEO-FLOWS-MARK
MASK=0xffff

log() { printf 'neo-flows-marks: %s\n' "$*"; }
die() {
	printf 'neo-flows-marks: %s\n' "$*" >&2
	exit 1
}

# The accounts of the services that are marked (the defaults are what the installer creates).
NEO_USER=neo
CADDY_USER=neo-caddy
CLOUDFLARED_USER=neo-cloudflared
DNS_USER=neo-dns
if [ -f "$ENV_FILE" ]; then
	# shellcheck source=/dev/null
	. "$ENV_FILE"
fi
for name in "$NEO_USER" "$CADDY_USER" "$CLOUDFLARED_USER" "$DNS_USER"; do
	[[ "$name" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "'$name' in $ENV_FILE is not a user name"
done

# <mark> <kind> <user name or cgroup path>
TABLE=(
	"0x11 user $CADDY_USER"
	"0x12 user $CLOUDFLARED_USER"
	"0x13 user $DNS_USER"
	"0x14 user $NEO_USER"
	"0x21 cgroup system.slice/docker.service"
	"0x22 cgroup system.slice/tailscaled.service"
	"0x23 cgroup system.slice/ssh.service"
	"0x24 cgroup system.slice/libvirtd.service"
)

# The rules of the mangle table that belong to the chain, in iptables-restore syntax (the same for both families).
# `rules users` leaves the unit (cgroup) rules out: the retry when a unit stopped between the check and the restore.
rules() {
	local only="${1:-}" entry mark kind target
	echo "*mangle"
	echo ":$CHAIN - [0:0]"
	for entry in "${TABLE[@]}"; do
		read -r mark kind target <<<"$entry"
		case "$kind" in
		user) getent passwd "$target" >/dev/null || continue ;;
		cgroup)
			[ "$only" != users ] || continue
			[ -d "$CGROUP_ROOT/$target" ] || continue
			;;
		esac
		case "$kind" in
		user) echo "-A $CHAIN -m owner --uid-owner $target -j CONNMARK --set-xmark $mark/$MASK" ;;
		cgroup) echo "-A $CHAIN -m cgroup --path $target -j CONNMARK --set-xmark $mark/$MASK" ;;
		esac
	done
	echo "COMMIT"
}

apply_one() {
	local ipt="$1" restore="$2" family="$3"
	if ! command -v "$ipt" >/dev/null; then
		[ "$family" = ipv6 ] || die "$family: $ipt is not installed (apt-get install iptables), so no marks were applied"
		log "$ipt is not installed, skipping $family"
		return 0
	fi
	if ! "$ipt" -t mangle -S >/dev/null 2>&1; then
		if [ "$family" = ipv6 ]; then
			log "$family: $ipt cannot list the mangle table here (no IPv6 firewall in this kernel?), skipping"
			return 0
		fi
		die "$family: $ipt cannot list the mangle table"
	fi
	# The chain must exist before the restore: a declaration of an existing chain flushes it and fills it in one step.
	"$ipt" -t mangle -N "$CHAIN" 2>/dev/null || true
	# A unit can stop between the check of its control group and the restore, and then the whole restore fails and no mark at
	# all is applied: once more without the unit rules (the unit's start runs this script again, through its WantedBy).
	if ! rules | "$restore" --noflush; then
		log "$family: the restore failed (a unit stopped?), trying again without the unit rules"
		rules users | "$restore" --noflush || die "$family: $restore failed, so no marks were applied"
	fi
	"$ipt" -t mangle -C OUTPUT -j "$CHAIN" 2>/dev/null || "$ipt" -t mangle -A OUTPUT -j "$CHAIN"
	log "$family: $CHAIN is in place ($(( $("$ipt" -t mangle -S "$CHAIN" | wc -l) - 1 )) rules)"
}

remove_one() {
	local ipt="$1"
	command -v "$ipt" >/dev/null || return 0
	while "$ipt" -t mangle -D OUTPUT -j "$CHAIN" 2>/dev/null; do :; done
	"$ipt" -t mangle -F "$CHAIN" 2>/dev/null || true
	"$ipt" -t mangle -X "$CHAIN" 2>/dev/null || true
}

[ "$(id -u)" -eq 0 ] || [ "${NEO_FLOWS_MARKS_NOROOT:-}" = 1 ] || die "run as root"
case "${1:-}" in
apply)
	apply_one iptables iptables-restore ipv4
	apply_one ip6tables ip6tables-restore ipv6
	;;
remove)
	remove_one iptables
	remove_one ip6tables
	log "removed"
	;;
*)
	echo "usage: neo-flows-marks.sh apply|remove" >&2
	exit 2
	;;
esac
