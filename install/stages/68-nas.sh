# shellcheck shell=bash disable=SC2034
# Stage 68: NAS support (4.2a). Installs nfs-common (mount.nfs, which systemd runs for the mount units that neo-helper
# writes) and makes /mnt/neo, the folder the shares are mounted below (one folder per share, made by the helper).
# Nothing here mounts anything or writes a unit: the helper does that when a share is added in Settings > Storage.
# NFS v3 (many NAS devices speak v3 only) is mounted with nolock, so the local rpcbind and rpc.statd are not needed; this
# stage does not start or stop rpcbind (Debian enables it with nfs-common, which listens on port 111 on all addresses;
# on a host that needs no other NFS client use "systemctl disable --now rpcbind.socket rpcbind.service").
# --no-nas skips the package and the folder. Uninstalling neo leaves the shares mounted (see uninstall.sh).

NEO_NAS_ROOT=/mnt/neo

if [ "${NO_NAS:-0}" -eq 1 ]; then
	log "nas: skipped (--no-nas)"
else
	nas_changed=0
	if ! command -v mount.nfs >/dev/null 2>&1; then
		log "installing nfs-common"
		export DEBIAN_FRONTEND=noninteractive
		apt-get update -qq
		apt-get install -y -qq --no-install-recommends nfs-common
		nas_changed=1
	fi
	if [ ! -d "$NEO_NAS_ROOT" ] || [ "$(stat -c '%a %U:%G' "$NEO_NAS_ROOT")" != "755 root:root" ]; then
		install -d -m 0755 -o root -g root "$NEO_NAS_ROOT"
		nas_changed=1
	fi
	if [ "$nas_changed" -eq 0 ]; then
		log "nas: no change"
	else
		# A helper that is running was started without /mnt/neo in its sandbox (the unit names it with a leading "-" so that
		# it starts without it): the next request must start a fresh one.
		systemctl stop neo-helper.service 2>/dev/null || true
	fi
fi
