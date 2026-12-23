#!/usr/bin/env bash
# Installs or upgrades neo on this host. Run as root from the extracted release tarball:
#   sudo bash install/install.sh [--bind ADDR] [--port N] [--login-user NAME] [--allow-tcg] [--no-virtio-win] [--virtio-win-iso PATH] [--no-tailscale] [--skip-gateway] [--no-nas] [--nic NAME] [--skip-bridge] [--confirm-seconds N]
#     [--no-docker] [--no-cloudflared] [--no-netflows] [--netflows] [--docker-pool CIDR] [--docker-proxy-subnet CIDR] [--docker-lan-subnet CIDR] [--yes]
#     [--role panel|worker] [--agent-keys FILE] [--release-archive FILE]
# Every stage in stages/ runs in file name order and is safe to run again.
# shellcheck disable=SC2034  # the variables below are read by the sourced stages
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELEASE_SRC="$(dirname "$HERE")"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

BIND=0.0.0.0
PORT=8080
BIND_GIVEN=0
PORT_GIVEN=0
LOGIN_USER=
ASSUME_YES=0
ALLOW_TCG=0
NO_VIRTIO_WIN=0
VIRTIO_WIN_ISO=
NO_TAILSCALE=0
SKIP_GATEWAY=0
NO_NAS=0
NIC_ARG=
SKIP_BRIDGE=0
CONFIRM_SECONDS=90
NO_DOCKER=0
NO_CLOUDFLARED=0
NO_NETFLOWS=0
NETFLOWS_FORCE=0
DOCKER_POOL_ARG=
DOCKER_PROXY_ARG=
DOCKER_LAN_ARG=
# The worker role (second box): --role worker installs the slim role, --agent-keys names the file with box 1's keys (see
# neo_agent_keys_read in lib.sh), --release-archive the tarball this tree was unpacked from (stage 40 keeps it as the packed copy).
ROLE_ARG=
AGENT_KEYS_FILE=
RELEASE_ARCHIVE=

usage() {
	echo "Usage: install.sh [--bind ADDR] [--port N] [--login-user NAME] [--allow-tcg] [--no-virtio-win] [--virtio-win-iso PATH] [--no-tailscale] [--skip-gateway] [--no-nas] [--nic NAME] [--skip-bridge] [--confirm-seconds N] [--no-docker] [--no-cloudflared] [--no-netflows] [--netflows] [--docker-pool CIDR] [--docker-proxy-subnet CIDR] [--docker-lan-subnet CIDR] [--yes] [--role panel|worker] [--agent-keys FILE] [--release-archive FILE]" >&2
	exit 2
}

while [ $# -gt 0 ]; do
	case "$1" in
	--bind) BIND="${2:-}"; BIND_GIVEN=1; shift 2 || usage ;;
	--port) PORT="${2:-}"; PORT_GIVEN=1; shift 2 || usage ;;
	--login-user) LOGIN_USER="${2:-}"; shift 2 || usage ;;
	--allow-tcg) ALLOW_TCG=1; shift ;;
	--no-virtio-win) NO_VIRTIO_WIN=1; shift ;;
	--virtio-win-iso) VIRTIO_WIN_ISO="${2:-}"; shift 2 || usage ;;
	--no-tailscale) NO_TAILSCALE=1; shift ;;
	--skip-gateway) SKIP_GATEWAY=1; shift ;;
	--no-nas) NO_NAS=1; shift ;;
	--nic) NIC_ARG="${2:-}"; shift 2 || usage ;;
	--skip-bridge) SKIP_BRIDGE=1; shift ;;
	--confirm-seconds) CONFIRM_SECONDS="${2:-}"; shift 2 || usage ;;
	--no-docker) NO_DOCKER=1; shift ;;
	--no-cloudflared) NO_CLOUDFLARED=1; shift ;;
	--no-netflows) NO_NETFLOWS=1; shift ;;
	--netflows) NETFLOWS_FORCE=1; shift ;;
	--docker-pool) DOCKER_POOL_ARG="${2:-}"; shift 2 || usage ;;
	--docker-proxy-subnet) DOCKER_PROXY_ARG="${2:-}"; shift 2 || usage ;;
	--docker-lan-subnet) DOCKER_LAN_ARG="${2:-}"; shift 2 || usage ;;
	--yes) ASSUME_YES=1; shift ;;
	--role) ROLE_ARG="${2:-}"; shift 2 || usage ;;
	--agent-keys) AGENT_KEYS_FILE="${2:-}"; shift 2 || usage ;;
	--release-archive) RELEASE_ARCHIVE="${2:-}"; shift 2 || usage ;;
	*) usage ;;
	esac
done

is_ip_literal "$BIND" || die "--bind must be an IPv4 or IPv6 address (0.0.0.0 and :: for all), got: $BIND"
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] \
	|| die "--port must be 1024-65535 (the service has no capability to bind lower ports), got: $PORT"
[[ "$CONFIRM_SECONDS" =~ ^[0-9]+$ ]] && [ "$CONFIRM_SECONDS" -ge 20 ] \
	|| die "--confirm-seconds must be a whole number of at least 20, got: $CONFIRM_SECONDS"
[ -z "$NIC_ARG" ] || [[ "$NIC_ARG" =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$ ]] \
	|| die "--nic must be an interface name, got: $NIC_ARG"
[ -z "$DOCKER_POOL_ARG" ] || cidr_valid "$DOCKER_POOL_ARG" \
	|| die "--docker-pool must be an IPv4 network such as $NEO_DOCKER_POOL_DEFAULT, got: $DOCKER_POOL_ARG"
[ -z "$DOCKER_PROXY_ARG" ] || cidr_valid "$DOCKER_PROXY_ARG" \
	|| die "--docker-proxy-subnet must be an IPv4 network such as $NEO_DOCKER_PROXY_DEFAULT, got: $DOCKER_PROXY_ARG"
[ -z "$DOCKER_LAN_ARG" ] || cidr_valid "$DOCKER_LAN_ARG" \
	|| die "--docker-lan-subnet must be an IPv4 network such as $NEO_DOCKER_LAN_DEFAULT, got: $DOCKER_LAN_ARG"

# The role of this host (neo_role_resolve stops a conflict with the recorded one) and what a worker needs from box 1: before any stage.
neo_role_resolve "$ROLE_ARG"
neo_worker_docker_choice "$HERE"
if neo_is_worker; then
	if [ -n "$AGENT_KEYS_FILE" ]; then
		neo_agent_keys_read "$AGENT_KEYS_FILE"
	else
		[ -s "$NEO_AGENT_KEYS" ] || die "--role worker needs --agent-keys FILE on the first install (box 1's address and keys)"
	fi
else
	[ -z "$AGENT_KEYS_FILE" ] || die "--agent-keys only goes with --role worker"
fi
[ -z "$RELEASE_ARCHIVE" ] || { [[ "$RELEASE_ARCHIVE" == /* ]] && [ -f "$RELEASE_ARCHIVE" ] && [ -r "$RELEASE_ARCHIVE" ]; } \
	|| die "--release-archive needs the absolute path of a readable file, got: $RELEASE_ARCHIVE"

# A local copy of the virtio-win driver ISO (a copy the owner already checked, see install/tools/virtio-win-crosscheck.sh)
# must be the pinned file: it is hashed here, before any stage changes anything, and again on the copy the stage installs.
if [ -n "$VIRTIO_WIN_ISO" ]; then
	[ "$NO_VIRTIO_WIN" -eq 0 ] || die "--virtio-win-iso and --no-virtio-win cannot be used together"
	[[ "$VIRTIO_WIN_ISO" == /* ]] || die "--virtio-win-iso needs an absolute path, got: $VIRTIO_WIN_ISO"
	[ -f "$VIRTIO_WIN_ISO" ] && [ -r "$VIRTIO_WIN_ISO" ] || die "--virtio-win-iso: no readable file at $VIRTIO_WIN_ISO"
	virtio_want="$(awk -v f="$NEO_VIRTIO_WIN" '$2 == f { print $1 }' "$HERE/virtio-win.sha256")"
	[[ "$virtio_want" =~ ^[0-9a-f]{64}$ ]] || die "install/virtio-win.sha256 has no hash for $NEO_VIRTIO_WIN"
	virtio_have="$(sha256sum "$VIRTIO_WIN_ISO" | awk '{ print $1 }')"
	[ "$virtio_have" = "$virtio_want" ] \
		|| die "$VIRTIO_WIN_ISO does not match the pinned SHA-256 of $NEO_VIRTIO_WIN (got $virtio_have, want $virtio_want); nothing was installed"
fi

# The stages set these. The recovery code is shown before the network change (stage 70, which may cut the ssh session)
# and last, even when a later step fails. A root-only copy is kept in $NEO_RECOVERY_FILE until the owner has
# confirmed at a terminal that it is stored elsewhere, so a lost terminal does not lose the code.
RECOVERY_CODE=
SETUP_URL=
show_recovery_code() {
	[ -n "$RECOVERY_CODE" ] || return 0
	cat <<EOF

##############################################################################
#  RECOVERY CODE
#
#    $RECOVERY_CODE
#
#  If /var/lib/neo/secret.key is lost, "sudo neo secrets recover" restores it
#  from this code and /var/lib/neo/secret.key.recovery.
#  The code alone opens nothing: keep /var/lib/neo/secret.key.recovery with
#  your backups. Store the code somewhere else, not on this machine
#  (password manager, paper).
#
#  In case this terminal is lost, a root-only copy is in
#  $NEO_RECOVERY_FILE
#  Show it again:  sudo cat $NEO_RECOVERY_FILE
#  Delete it once the code is stored:  sudo shred -u $NEO_RECOVERY_FILE
##############################################################################
EOF
	if [ "$ASSUME_YES" -ne 1 ] && [ -t 0 ]; then
		read -r -p "Press Enter once the recovery code is stored (the copy is then deleted). " _ || true
		shred -u "$NEO_RECOVERY_FILE" 2>/dev/null || rm -f "$NEO_RECOVERY_FILE"
		RECOVERY_CODE=
	fi
}
show_secrets() {
	local code=$?
	show_recovery_code
	if [ -z "$RECOVERY_CODE" ] && [ -e "$NEO_RECOVERY_FILE" ]; then
		printf '\nThe recovery code of an earlier run is still in %s (root only).\nShow it: sudo cat %s\nDelete it once the code is stored elsewhere: sudo shred -u %s\n' \
			"$NEO_RECOVERY_FILE" "$NEO_RECOVERY_FILE" "$NEO_RECOVERY_FILE"
	fi
	if [ -n "$SETUP_URL" ]; then
		printf '\nOpen this one-time link within 30 minutes to set the owner password:\n\n  %s\n\n' "$SETUP_URL"
	fi
	return "$code"
}
trap show_secrets EXIT

for stage in "$HERE"/stages/*.sh; do
	# A worker runs a short list of stages, every other host all but 59 (neo_stage_runs); a panel does not mention the one it leaves out.
	if ! neo_stage_runs "$stage"; then
		if neo_is_worker; then log "stage $(basename "$stage" .sh) skipped (worker role)"; fi
		continue
	fi
	log "stage $(basename "$stage" .sh)"
	# shellcheck source=/dev/null
	. "$stage"
done

# ~/.neo/deploy keeps the last three deploys by hand, ~/.neo/logs drops logs older than 30 days (stage 73; as the login user).
# A worker does not run stage 73, so the function is not defined there: call it only when the stage ran.
if neo_stage_runs 73; then
	files_home_tidy "$RELEASE_SRC"
fi

log "checking the installation"
bash "$HERE/verify.sh"
