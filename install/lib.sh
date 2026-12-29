# shellcheck shell=bash disable=SC2034
# Shared by install.sh, its stages and verify.sh. Sourced, never run.

NEO_USER=neo
NEO_OPT=/opt/neo
NEO_STATE=/var/lib/neo
# Where neo-helper bind-mounts the Notes folder of a NAS share: root-owned and outside $NEO_STATE (neo can rename what it owns).
NEO_NOTES_MOUNT=/var/lib/neonotesnas
# The same for Memory's folder on a NAS share.
NEO_MEMORY_MOUNT=/var/lib/neomemorynas
NEO_ETC=/etc/neo
NEO_ENV_FILE=$NEO_ETC/neo.env
NEO_SYSTEMD_DIR=/etc/systemd/system
NEO_UNIT=$NEO_SYSTEMD_DIR/neo.service
NEO_NOTES_BIND_UNIT=$NEO_SYSTEMD_DIR/var-lib-neonotesnas.mount
NEO_MEMORY_BIND_UNIT=$NEO_SYSTEMD_DIR/var-lib-neomemorynas.mount
# The unit of builds before the root-owned mount point: a bind onto /var/lib/neo/notesnas, a folder neo owns.
NEO_LEGACY_NOTES_UNIT=$NEO_SYSTEMD_DIR/var-lib-neo-notesnas.mount
NEO_HELPER_RUN=/run/neo-helper
# The socket of Memory's search index (stage 81).
NEO_MEMORY_RUN=/run/neo-memory
# The power button (stage 61): logind ignores the key, neo-power.service (root) reads it instead.
NEO_POWER_LOGIND_DROPIN=/etc/systemd/logind.conf.d/neo-power.conf
# A virtual machine keeps its power key: an ACPI guest lists a "Power Button", and that is how the hypervisor asks it to shut down
# (`virsh shutdown`, libvirt-guests, a Proxmox "Shutdown"). neo-power would turn that into a "single press" that does nothing, so a VM
# gets neither the service nor the logind drop-in (stage 61), and verify.sh checks they are absent there.
host_is_vm() { systemd-detect-virt --vm --quiet 2>/dev/null; }
# Takes neo-power.service and the logind drop-in away and tells logind (the uninstaller, and stage 61 on a VM). Returns 0 when it removed
# something, 1 when there was nothing. The unit holds no state.
power_button_remove() {
	[ -e "$NEO_SYSTEMD_DIR/neo-power.service" ] || [ -e "$NEO_POWER_LOGIND_DROPIN" ] || return 1
	systemctl disable --now neo-power.service 2>/dev/null || true
	rm -f "$NEO_SYSTEMD_DIR/neo-power.service" "$NEO_POWER_LOGIND_DROPIN"
	# the state lock's drop-in (stage 89) and the link it made in neo-unlocked.target.wants go with the unit
	rm -rf "$NEO_SYSTEMD_DIR/neo-power.service.d" "$NEO_SYSTEMD_DIR/neo-unlocked.target.wants/neo-power.service"
	# the folder only when empty: other drop-ins there are the owner's
	rmdir "${NEO_POWER_LOGIND_DROPIN%/*}" 2>/dev/null || true
	systemctl daemon-reload
	# logind reads its configuration again on SIGHUP. A container without logind (the dev target) has none: not an error.
	systemctl kill -s HUP systemd-logind 2>/dev/null || true
	return 0
}

# Whether something is mounted at a slot folder, read from the mount table (field 5 of /proc/self/mountinfo) and not from the
# folder: a disk that was pulled out answers every question about its folder with an error. A table that cannot be read counts as
# mounted. NEO_MOUNTINFO is for tests.
data_disk_mounted() {
	local found=0
	awk -v p="$1" '$5 == p { found = 1 } END { exit !found }' "${NEO_MOUNTINFO:-/proc/self/mountinfo}" 2>/dev/null || found=$?
	[ "$found" -ne 1 ]
}

# The opened volume of an encrypted data disk, asked of the kernel: data_disk_volume <slot> <volume id>. Prints "none" (nothing is
# open under its name), "ours", "gone" (ours, and the disk under it was pulled out) or "other" (another one has the name: it is
# never closed). NEO_SYS_DEV_BLOCK is for tests.
data_disk_volume() {
	local number sys="${NEO_SYS_DEV_BLOCK:-/sys/dev/block}" under
	number="$(stat -Lc '%Hr:%Lr' -- "/dev/mapper/neo-$1" 2>/dev/null)" || {
		echo none
		return 0
	}
	if [ "$(cat "$sys/$number/dm/uuid" 2>/dev/null)" != "CRYPT-LUKS2-${2//-/}-neo-$1" ]; then
		echo other
		return 0
	fi
	for under in "$sys/$number"/slaves/*/dev; do
		[ ! -e "$under" ] || {
			echo ours
			return 0
		}
	done
	echo gone
}

# What lies on top at a slot folder, by the mount table: data_disk_top <slot folder> <device the unit mounts>. Prints "none", "ours"
# (the disk the unit names, with nothing else under it), "ours-over" (that disk on something else), "gone" (a disk the kernel
# no longer has) or "other", which is also what counts when it cannot be told. The helper has the same rule
# (apps/server/src/helper/data-disks.ts). NEO_SYS_DEV_BLOCK is for tests.
data_disk_top() {
	local found device top one
	local -a stack
	found="$(awk -v p="$1" '
		index($5, p "/") == 1 { inside = 1 }
		$5 == p { stack = stack " " $3 }
		END { print inside ? "inside" : stack }' "${NEO_MOUNTINFO:-/proc/self/mountinfo}" 2>/dev/null)" || {
		echo other
		return 0
	}
	read -r -a stack <<<"$found"
	if [ "${#stack[@]}" -eq 0 ]; then
		echo none
		return 0
	fi
	top="${stack[-1]}"
	device="$(stat -Lc '%Hr:%Lr' -- "$2" 2>/dev/null)" || device=""
	if [ "$top" = inside ]; then
		echo other
	elif [ "$top" = "$device" ]; then
		for one in "${stack[@]}"; do
			[ "$one" = "$device" ] || {
				echo ours-over
				return 0
			}
		done
		echo ours
	elif [[ "$top" != 0:* ]] && [ ! -e "${NEO_SYS_DEV_BLOCK:-/sys/dev/block}/$top" ]; then
		echo gone
	else
		echo other
	fi
}

# Docker's store on a data disk (install/docker/neo-docker-store.sh), for uninstall.sh: docker_store_remove <slot root> <unit folder>, before
# data_disks_remove. Docker is stopped, the bind taken off, the unit and its drop-ins go. No file on the disk is touched, and the message says where
# the images are: from then on Docker would start with an empty store.
docker_store_remove() {
	local root="$1" units="$2" unit="$2/neo-docker-store.service" drop slot dir
	[ -f "$unit" ] && [ ! -L "$unit" ] && [ "$(head -n 1 "$unit")" = "# written by neo-helper" ] || return 0
	slot="$(sed -n 's/^ExecStart=[^ ]* up \(disk[1-8]\) .*/\1/p' "$unit")"
	dir="$root/$slot/neod/docker/containerd"
	if ! systemctl stop docker.socket docker.service containerd.service neo-docker-store.service; then
		log "docker: Docker could not be stopped, so its store stays where it is: $dir, with the unit $unit. Stop Docker and run this again"
		return 0
	fi
	for drop in "$units"/{docker.service,docker.socket,containerd.service}.d; do
		if [ -f "$drop/60-neo-docker-store.conf" ]; then
			rm -f -- "$drop/60-neo-docker-store.conf"
			rmdir -- "$drop" 2>/dev/null || true
		fi
	done
	rm -f -- "$unit"
	systemctl daemon-reload
	log "docker: Docker is stopped. Its images, layers and containers stay on the data disk, in $dir"
	log "docker: started now it has no images (volumes and stacks are not affected). To keep them, mount the disk and copy them back while Docker is stopped: rsync -aHAXS <disk>/neod/docker/containerd/ /var/lib/containerd/"
}

# The place (disk1 to disk8) of the data disk Docker's store is on, when that disk is not connected or does not work (after errors it is still mounted,
# but read only, shut down or not readable): Docker cannot run then, and nothing is wrong with it. Fails in every other case.
# docker_store_away [unit folder] [slot root]
docker_store_away() {
	local units="${1:-$NEO_SYSTEMD_DIR}" root="${2:-${NEO_DATA_DISKS_ROOT:-/srv/disks}}" slot options
	[ -f "$units/containerd.service.d/60-neo-docker-store.conf" ] || return 1
	slot="$(sed -n 's/^ExecStart=[^ ]* up \(disk[1-8]\) .*/\1/p' "$units/neo-docker-store.service" 2>/dev/null)" || return 1
	[ -n "$slot" ] || return 1
	if mountpoint -q "$root/$slot"; then
		options="$(findmnt -nro OPTIONS "$root/$slot" 2>/dev/null | tail -n 1)" || options=""
		if ! [[ ",$options," =~ ,(ro|emergency_ro|shutdown), ]] &&
			[ -n "$(timeout -k 5 20 ls -A -- "$root/$slot/neod/docker/containerd" 2>/dev/null)" ]; then
			return 1
		fi
	fi
	printf '%s' "$slot"
}

# Data disks (Disk > Drives), for uninstall.sh: data_disks_remove <slot root> <unit folder>. Each mount unit neod wrote is stopped,
# and only when its disk is unmounted are the unit and its drop-in removed, then the empty slot folders
# (tools/data-disk-folders.sh). An encrypted disk is closed too, and its keys stay (NEO_DISK_KEYS): without them only its recovery
# key opens it. Nothing on a disk is read, changed or removed. A disk that cannot be unmounted is left as it is,
# with a sentence that says how to finish.
data_disks_remove() {
	local root="$1" units="$2" unit name slot dir uuid volume what open top drop finish stopped removed=0 locked=0
	local -a drops
	if [ -n "$(systemctl list-units --no-legend --state=active,activating 'neo-drive-*' 2>/dev/null)" ]; then
		log "drives: a drive is still being worked on (neo-drive-*); that finishes on its own"
	fi
	for unit in "$units"/srv-disks-disk[1-8].mount; do
		[ -f "$unit" ] && [ ! -L "$unit" ] || continue
		[ "$(head -n 1 "$unit")" = "# written by neo-helper" ] || continue
		name="${unit##*/}"
		slot="${name#srv-disks-}"
		slot="${slot%.mount}"
		dir="$root/$slot"
		drop="" volume="" open="" drops=()
		uuid="$(sed -n 's|^What=/dev/disk/by-uuid/||p' "$unit")"
		what="/dev/disk/by-uuid/$uuid"
		if grep -qx "What=/dev/mapper/neo-$slot" "$unit"; then
			# an encrypted disk: its partition shows the id of the volume, and a unit of its own opens that
			volume="$(sed -n 's|^# encrypted volume ||p' "$unit")"
			uuid="$volume"
			what="/dev/mapper/neo-$slot"
			open="neo-data-disk-open@$slot.service"
			drops+=("$units/dev-mapper-neo\\x2d$slot.device.d")
		fi
		if [[ "$uuid" =~ ^[0-9a-f-]{36}$ ]]; then
			# systemd writes "-" in a device path as \x2d
			drop="$units/dev-disk-by\\x2duuid-${uuid//-/\\x2d}.device.d"
			drops+=("$drop")
		fi
		# Each step only after the one before it worked. (The single quotes stand inside double ones: $drop is filled in.)
		# shellcheck disable=SC2016
		finish="systemctl disable --now $name && rm '$unit'${drop:+ '$drop/50-neo-timeout.conf' && rmdir --ignore-fail-on-non-empty '$drop'} && systemctl daemon-reload && chattr -i '$dir' && rmdir '$dir'"
		if [ -n "$open" ]; then
			finish="systemctl stop $open && $finish && rm -r '$units/$open' '${drops[0]}'"
			if [ "$(data_disk_volume "$slot" "$volume")" = other ]; then
				log "data disks: something else is open as /dev/mapper/neo-$slot, so neod left it and the place $dir. Close it, then: $finish"
				continue
			fi
		fi
		# Only neod's disk and a disk that is gone are taken off. Mounts lie on each other: looked at again after each.
		stopped=0
		for _ in 1 2 3 4 5 6 7 8; do
			top="$(data_disk_top "$dir" "$what")"
			# the volume of a disk that was pulled out is still there, with nothing under it
			if [ "$top" = ours ] && [ -n "$open" ] && [ "$(data_disk_volume "$slot" "$volume")" = gone ]; then top=gone; fi
			case "$top" in
			ours)
				systemctl stop "$name" >/dev/null 2>&1 || break
				stopped=1
				;;
			# not a stop of the unit: that goes on to what lies under the top
			ours-over) umount -- "$dir" 2>/dev/null || break ;;
			gone) umount -l -- "$dir" 2>/dev/null || break ;;
			*) break ;;
			esac
		done
		case "$(data_disk_top "$dir" "$what")" in
		none) [ "$stopped" -eq 1 ] || systemctl stop "$name" >/dev/null 2>&1 || true ;;
		other)
			log "data disks: something else is mounted at $dir, so neod left it. Look with: findmnt -R '$dir'. Unmount it, then: $finish"
			continue
			;;
		*)
			log "data disks: $dir is still mounted (something is using it), so the disk was left as it is. Close what uses it, then: $finish"
			continue
			;;
		esac
		if [ -n "$open" ]; then
			systemctl stop "$open" >/dev/null 2>&1 || true
			# one that was not opened by its unit
			if [ "$(data_disk_volume "$slot" "$volume")" != none ] && ! cryptsetup close -- "neo-$slot" >/dev/null 2>&1; then
				log "data disks: the encrypted disk of $dir is still open (something is using it), so it was left as it is. Close what uses it, then: $finish"
				continue
			fi
			locked=1
		fi
		systemctl disable --quiet "$name" >/dev/null 2>&1 || true
		for drop in ${drops[@]+"${drops[@]}"}; do
			rm -f -- "$drop/50-neo-timeout.conf"
			rmdir -- "$drop" 2>/dev/null || true
		done
		if [ -n "$open" ]; then rm -f -- "$units/$open"; fi
		rm -f -- "$unit"
		removed=1
	done
	if [ -d "$root" ] && [ ! -L "$root" ]; then
		{ unshare --mount --propagation private -- bash "${BASH_SOURCE[0]%/*}/tools/data-disk-folders.sh" remove "$root" "$units" 2>&1 ||
			echo "the folders below $root could not all be removed"; } |
			while read -r name; do log "data disks: $name"; done
		rmdir -- "$root" 2>/dev/null || true
	fi
	if [ "$removed" -eq 1 ]; then
		systemctl daemon-reload
		log "data disks: neod's mounts are removed; the files on the disks stay"
	fi
	if [ "$locked" -eq 1 ]; then
		log "data disks: an encrypted disk was closed. Its keys stay in $NEO_DISK_KEYS until you remove them: without them only its recovery key opens it"
	fi
}

# The keys of encrypted data disks (apps/server/src/helper/disk-key-child.ts), root's alone.
NEO_DISK_KEYS=/etc/neo/disk-keys
# /etc/neo, for `uninstall.sh --purge-data`: neo_etc_remove <folder>. All of it but the keys of encrypted data disks: those disks
# are not neod's to give up, and what is on them is gone with the keys when nobody kept the recovery key.
neo_etc_remove() {
	# its folders stay when the last key is gone, so files are looked for
	if [ -d "$1/disk-keys" ] && [ ! -L "$1/disk-keys" ] && [ -n "$(find "$1/disk-keys" ! -type d -print -quit)" ]; then
		find "$1" -mindepth 1 -maxdepth 1 ! -name disk-keys -exec rm -rf -- {} +
		chown root:root "$1"
		chmod 0700 "$1"
		log "$1/disk-keys stays: the keys of your encrypted data disks. Remove it by hand when you do not need those disks, or have their recovery keys"
		return 0
	fi
	rm -rf -- "$1"
}

# The file browser (stage 73): the sockets of the two file services, and the drop-in that names the login user.
NEO_FILES_RUN=/run/neo-files
# neo Drop (stage 74): the group that may open the internal socket, the runtime folder, the local Drop folders, and the mount points
# of the confined file process (neo-drop-files.service).
NEO_DROP_GROUP=neo-drop
NEO_DROP_RUN=/run/neo-drop
# systemd-tmpfiles makes $NEO_DROP_RUN (owner neo, group neo-drop, mode 2710), at the boot and from stages 50 and 74 (ensure_drop_runtime_folder).
NEO_DROP_TMPFILES=/etc/tmpfiles.d/neo-drop.conf
# The socket Caddy's tunnel server dials for the Drop hostname: neo-drop-public.socket makes it (owner neo-caddy, mode 0600).
NEO_DROP_PUBLIC_SOCKET=/run/neo-drop-public.sock
# The public sign-in for apps (stage 74, 74-signin.sh): as Drop's public service, a group, a folder for neo's socket and the socket
# Caddy dials.
NEO_SIGNIN_GROUP=neo-signin
NEO_SIGNIN_RUN=/run/neo-signin
NEO_SIGNIN_TMPFILES=/etc/tmpfiles.d/neo-signin.conf
NEO_SIGNIN_PUBLIC_SOCKET=/run/neo-signin-public.sock
NEO_DROP_DIR=$NEO_STATE/drop
NEO_DROP_STAGING=$NEO_STATE/drop-staging
NEO_DROP_MOUNT_ROOT=/drop
NEO_DROP_MOUNTS="$NEO_DROP_MOUNT_ROOT/root $NEO_DROP_MOUNT_ROOT/staging $NEO_DROP_MOUNT_ROOT/id $NEO_DROP_MOUNT_ROOT/sock"
# The Network tab (stage 79): the system user of the three capture units (conntrack events, a conntrack dump, a fixed-filter
# tcpdump), the directory of their sockets, the owner marks script, and the kernel settings the feature depends on.
NEO_FLOWS_USER=neo-flows
NEO_FLOWS_RUN=/run/neo-flows
NEO_FLOWS_LIB=/usr/local/lib/neo/flows
NEO_PROC_SYS=/proc/sys
NEO_FLOWS_MODULES=/etc/modules-load.d/neo-flows.conf
NEO_FLOWS_SYSCTL=/etc/sysctl.d/61-neo-flows.conf
NEO_FLOWS_UNITS="neo-flows-ct.socket neo-flows-ctdump.socket neo-flows-pcap.socket neo-flows-ct@.service neo-flows-ctdump@.service neo-flows-pcap@.service neo-flows-marks.service"
# Encrypted state (stage 58, 89; docs/superpowers/specs/2026-11-26-state-encryption-design.md): dormant unless the config file
# exists. The group of the unlock socket (the lock page's dynamic user and neo are in it), where binds.sh and its lists are installed,
# the readable-root SSH keys and the unit files stage 58 installs. NEO_STATE_LOCK_ROOT is put in front of the absolute paths of
# the stage by tests only.
NEO_STATE_LOCK_CONF=$NEO_ETC/state-lock.conf
NEO_STATE_LOCK_GROUP=neo-unlock
NEO_STATE_LOCK_LIB=/usr/local/lib/neo/state-lock
NEO_APT_CONF_DIR=/etc/apt/apt.conf.d
NEO_STATE_MOUNT=/srv/neo-state
NEO_UNLOCK_TLS_DIR=$NEO_ETC/unlock-tls
NEO_UNLOCK_DNS_DIR=$NEO_ETC/unlock-dns
NEO_SSH_AUTH_DIR=/etc/ssh/authorized_keys
NEO_SSHD_DROPIN=/etc/ssh/sshd_config.d/50-neo-state.conf
# LLMNR off while the state lock is configured (E3b review 14, m7): systemd-resolved's own setting, and NetworkManager's, which would undo it
NEO_RESOLVED_DROPIN=/etc/systemd/resolved.conf.d/50-neo-no-llmnr.conf
NEO_NM_DROPIN=/etc/NetworkManager/conf.d/50-neo-no-llmnr.conf
NEO_FSTAB=/etc/fstab
NEO_STATE_LOCK_UNITS="neo-locked.target neo-unlocked.target neo-state-mount.service neo-state-binds.service neo-unlock-open.socket neo-unlock-open.service neo-unlock-web.service neo-dns-locked-lan.service neo-dns-locked-ts.service"
# The gateway (stage 75): Caddy and its state, the directories neo writes configuration into, the two service accounts.
NEO_CADDY_USER=neo-caddy
NEO_DNS_USER=neo-dns
NEO_CADDY_DIR=$NEO_OPT/caddy
NEO_CADDY_BIN=$NEO_CADDY_DIR/caddy
NEO_CADDY_STATE=/var/lib/neo-caddy
NEO_GATEWAY_STATE=/var/lib/neo-gateway
NEO_CADDY_RUN=/run/neo-caddy
# Where the uninstaller moves the binary so that Caddy keeps running without /opt/neo.
NEO_CADDY_KEPT_DIR=/usr/local/lib/neo-caddy
NEO_CADDY_BOOTSTRAP=/usr/share/neo/caddy-bootstrap.json
NEO_GATEWAY_POLKIT_RULE=/etc/polkit-1/rules.d/51-neo-gateway.rules
# cloudflared (stage 77, 3.12): the Cloudflare Tunnel connector. Its token is written by neo (0600) and read by systemd as the
# unit's credential; the log is read by neo through the group.
NEO_CLOUDFLARED_USER=neo-cloudflared
NEO_CLOUDFLARED_DIR=$NEO_STATE/cloudflared
NEO_CLOUDFLARED_TOKEN=$NEO_CLOUDFLARED_DIR/tunnel.token
NEO_CLOUDFLARED_LOG_DIR=/var/log/neo-cloudflared
NEO_CLOUDFLARED_UNIT=$NEO_SYSTEMD_DIR/neo-cloudflared.service
NEO_CLOUDFLARED_LOGROTATE=/etc/logrotate.d/neo-cloudflared
# Where the uninstaller moves the token so that cloudflared keeps its published names without /var/lib/neo.
NEO_CLOUDFLARED_KEPT_DIR=/var/lib/neo-cloudflared
NEO_BIN=/usr/local/bin/neo
NEO_TMUX_CONF=/usr/share/neo/tmux.conf
# The comment that marks neo's line in the login user's authorized_keys, and what the line allows (spec 4.1).
NEO_KEY_COMMENT=neo-terminal
# restrict: no agent/X11 forwarding, no ~/.ssh/rc, no commands of its own; pty: a terminal; port-forwarding: ssh -L to the
# unix socket of the VS Code server (restrict alone refuses every forward). Keep in step with TERMINAL_KEY_OPTIONS
# (packages/host/src/key-options.ts); tests/unit-scripts/neo-key-line.test.ts compares the two.
NEO_KEY_OPTIONS='from="127.0.0.1,::1",restrict,pty,port-forwarding'

# The worker role (second box, stage 59). Box 1's control key logs in as neo; sshd forces every session of it into neo-agent. Both key
# files are root's and neo cannot write them, so a process running as neo cannot add a key for itself (design: second-box).
NEO_SSH_DIR=$NEO_ETC/ssh
NEO_AGENT_KEYS=$NEO_SSH_DIR/agent.keys
NEO_TERMINAL_KEYS=$NEO_SSH_DIR/terminal.keys
NEO_AGENT_SSHD_DROPIN=/etc/ssh/sshd_config.d/40-neo-agent.conf
NEO_AGENT_BIN=$NEO_OPT/bin/neo-agent
# The comments that mark the two keys of box 1 in the files above.
NEO_AGENT_KEY_COMMENT=neo-agent
NEO_BOX_TERMINAL_COMMENT=neo-box-terminal
# What the terminal key of box 1 allows: the same as the key neo uses on its own host (NEO_KEY_OPTIONS), for the address of box 1.
NEO_BOX_TERMINAL_OPTIONS='restrict,pty,port-forwarding'
# A packed copy of every installed release (stage 40), so box 1 can send it to box 2 at adoption and at every update.
NEO_PACKAGES_DIR=$NEO_OPT/packages
# Where the updater runs install.sh from (update/run.sh: the unpacked signed build), and from nowhere else.
NEO_STAGED_INSTALL=/var/lib/neo-update/staged/neo/install

# libvirt storage pools of the VM feature (directory pools, created by stage 65). Stages call
# `virsh -c qemu:///system ...` literally, never through a variable.
NEO_POOL_VMS=neo-vms
NEO_POOL_VMS_DIR=/var/lib/libvirt/images/neo-vms
NEO_POOL_ISO=neo-iso
NEO_POOL_ISO_DIR=/var/lib/libvirt/images/neo-iso
NEO_POLKIT_RULE=/etc/polkit-1/rules.d/50-neo-jobs.rules
NEO_JOBS_DIR=$NEO_STATE/jobs
NEO_NET_STATE=/var/lib/neo-net
NEO_NET_LIB=/usr/local/lib/neo/net
# What neo-helper runs for Settings > Date, time & name (stage 67).
NEO_HOST_LIB=/usr/local/lib/neo/host
# Trivy (stage 71): the pinned binary (root-owned), its database cache and the scratch folder of a scan (both neo's).
NEO_TRIVY_BIN=/usr/local/lib/neo/trivy
NEO_TRIVY_CACHE=$NEO_STATE/trivy
NEO_TMP=$NEO_STATE/tmp
NEO_NET_BOOT_UNIT=/etc/systemd/system/neo-net-boot-rollback.service
# Docker (stage 72). The address plan (D6): the default pool Docker hands to ordinary stack networks (size /24 each),
# neo-proxy (internal, fixed service IPs), and the pool of the stacks that may reach the LAN. The installer refuses
# ranges that overlap a host route; docker0 keeps whatever Docker chose and is read back from the running daemon.
NEO_DOCKER_POOL_DEFAULT=172.20.0.0/14
NEO_DOCKER_PROXY_DEFAULT=172.30.0.0/16
NEO_DOCKER_LAN_DEFAULT=172.29.0.0/16
NEO_DOCKER_LIB=/usr/local/lib/neo/docker
NEO_DOCKER_FW_ENV=$NEO_DOCKER_LIB/firewall.env
NEO_DOCKER_FW_UNIT=/etc/systemd/system/neo-docker-firewall.service
NEO_DOCKER_DROPIN_DIR=/etc/systemd/system/neo.service.d
NEO_DOCKER_DROPIN=$NEO_DOCKER_DROPIN_DIR/10-docker.conf
NEO_STACKS_DIR=/srv/stacks
# The group of /srv/stacks: neo and the login user. Not group neo: that one owns the root helper's socket.
NEO_STACKS_GROUP=neo-stacks
# The App Store's folders for the owner's own files on this disk, owned like the stacks folder.
NEO_DATA_DIR=/srv/data
NEO_STACKS_STATE=$NEO_STATE/stacks
NEO_DOCKER_STATE=$NEO_STATE/docker
# iCloud archives kept on this host (Backups); the login user reads them through the group of /srv/stacks.
NEO_ICLOUD_DIR=/srv/icloud
# Takeout files and neo's copy of Google Photos kept on this host (Backups); the login user reads them through the group of /srv/stacks (mode 2750: the group reads, only neo writes).
NEO_TAKEOUT_DIR=/srv/takeout
# Docker's apt signing key: the primary key fingerprint, and the version floors of the Engine and the Compose plugin.
NEO_DOCKER_KEY_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
NEO_DOCKER_MIN_VERSION=28.0
NEO_COMPOSE_MIN_VERSION=2.33
# The recovery code, kept (root only) until the owner has stored it elsewhere: a dropped ssh session must not lose it.
NEO_RECOVERY_FILE=/root/neo-recovery-code.txt
NEO_VIRTIO_WIN=virtio-win-0.1.266.iso
NEO_VIRTIO_WIN_URL=https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/archive-virtio/virtio-win-0.1.266-1/virtio-win-0.1.266.iso

# Set by a stage when the running service must be restarted to pick up a change.
NEO_RESTART=0

# Whether the Notes bind unit is enabled. The unit has no [Install] section, so its state is "static", and `systemctl is-enabled`
# exits 0 for static: the printed state is judged, not the exit code.
notes_bind_unit_enabled() {
	case "$(systemctl is-enabled var-lib-neonotesnas.mount 2>/dev/null || true)" in
		enabled | enabled-runtime | linked | linked-runtime) return 0 ;;
		*) return 1 ;;
	esac
}

# Whether something is mounted ON the Notes mount point (the NAS folder bound there by neo-helper). Read from the mount table
# (field 5 of /proc/self/mountinfo), not with stat or mountpoint: those talk to the NFS server, and a stale or slow share would
# hang or fail here. NEO_MOUNTINFO is for tests.
notes_mount_point_mounted() {
	awk -v p="$NEO_NOTES_MOUNT" '$5 == p { found = 1 } END { exit !found }' "${NEO_MOUNTINFO:-/proc/self/mountinfo}" 2>/dev/null
}

# Creates the Notes mount point, or repairs its owner and mode, only while nothing is mounted on it. With the share mounted, the
# folder at that path is the NAS's root folder (owned by the squashed NAS user, and root cannot chown over NFS all_squash):
# chown or chmod there fails with "Operation not permitted" and would end the install. The root-owned mount point underneath
# is left as it is (it was made before the first mount).
ensure_notes_mount_point() {
	if notes_mount_point_mounted; then
		log "$NEO_NOTES_MOUNT has the Notes folder of a NAS share mounted on it: its mount point is left as it is"
		return 0
	fi
	install -d -m 0755 -o root -g root "$NEO_NOTES_MOUNT" ||
		warn "$NEO_NOTES_MOUNT could not be created or repaired; Notes shows the NAS as down until it is (verify.sh checks it)"
}

# The same two for Memory's mount point (neo-helper binds <share>/<box>/memory onto it).
memory_mount_point_mounted() {
	awk -v p="$NEO_MEMORY_MOUNT" '$5 == p { found = 1 } END { exit !found }' "${NEO_MOUNTINFO:-/proc/self/mountinfo}" 2>/dev/null
}

ensure_memory_mount_point() {
	if memory_mount_point_mounted; then
		log "$NEO_MEMORY_MOUNT has the Memory folder of a NAS share mounted on it: its mount point is left as it is"
		return 0
	fi
	install -d -m 0755 -o root -g root "$NEO_MEMORY_MOUNT" ||
		warn "$NEO_MEMORY_MOUNT could not be created or repaired; Memory cannot use a NAS until it is (verify.sh checks it)"
}

# Whether the state lock is configured on this host (the config file exists). Without it every state-lock step does nothing.
state_lock_configured() {
	[ -e "${NEO_STATE_LOCK_ROOT:-}$NEO_STATE_LOCK_CONF" ]
}

# The ReadWritePaths that `systemctl show neo.service` lists (what verify.sh expects): the unit's own, and with the state lock configured the
# drop-in 61-neo-unlock-dns.conf adds -/etc/neo/unlock-dns after them (E3b bug 11). $1: NEO_DOCKER (1: the stacks folder is writable too).
neo_expected_rw_paths() {
	local extra=""
	if state_lock_configured; then extra=" -$NEO_UNLOCK_DNS_DIR"; fi
	if [ "${1:-}" = 1 ]; then
		printf '%s' "$NEO_STATE -$NEO_GATEWAY_STATE -$NEO_NOTES_MOUNT -$NEO_MEMORY_MOUNT -$NEO_DROP_RUN -$NEO_SIGNIN_RUN $NEO_STACKS_DIR$extra"
	else
		printf '%s' "$NEO_STATE -$NEO_GATEWAY_STATE -$NEO_NOTES_MOUNT -$NEO_MEMORY_MOUNT -$NEO_DROP_RUN -$NEO_SIGNIN_RUN$extra"
	fi
}

# True when the state paths are bound into place (or the state lock is not configured). Run by install.sh before any stage
# writes: with the volume locked, /var/lib/neo and friends are empty folders on the readable root, and a stage that wrote
# there would put names on it (and a fresh empty neo.db next to the real one).
state_lock_ready() {
	state_lock_configured || return 0
	[ -x "${NEO_STATE_LOCK_ROOT:-}$NEO_STATE_LOCK_LIB/binds.sh" ] || return 1
	"${NEO_STATE_LOCK_ROOT:-}$NEO_STATE_LOCK_LIB/binds.sh" check >/dev/null 2>&1
}

# For every unit of install/state-lock/units.list that exists on this host: the drop-in 50-neo-state.conf (Requires and After
# neo-state-binds.service), and, unless the line says `ondemand`, the unit is taken out of multi-user.target (`systemctl
# disable`) and wanted by neo-unlocked.target instead. Safe to repeat: it only acts on what differs. Stage 89 calls it after
# every stage that installs or enables a unit (those stages enable their units again on an upgrade).
state_lock_wire_units() {
	# shellcheck source=state-lock/rewire.sh
	. "$HERE/state-lock/rewire.sh"
	neo_rewire_units "$HERE/state-lock"
}

# What sshd would do for the login user connecting to one address of this host (`sshd -T -C`, which evaluates Match blocks):
# prints one line per problem, returns 1 when there is one (review I10, m7). The keys must come from the root copy, public key
# authentication must be on, and AllowUsers/AllowGroups, when set, must let the login user in.
#   state_lock_sshd_problems <login> <address> [port]
# Without a port every port sshd listens on is judged (`sshd -T`, no Match criteria; 22 when it names none): a `Match LocalPort` block is evaluated for
# the port the host is reached on (E3b review 14, m3). A finding for a port other than 22 ends with "(port N)".
state_lock_sshd_problems() {
	local ports port bad=0 out
	if [ -n "${3:-}" ]; then
		_state_lock_sshd_problems_port "$1" "$2" "$3"
		return
	fi
	# the ports of `port` lines and of `listenaddress host:port` / `[v6]:port` lines (a ListenAddress with a port and no Port line; review 15, N7)
	ports="$(sshd -T 2>/dev/null | awk '
		function add(n) { if (n ~ /^[0-9]+$/ && !seen[n]++) print n }
		tolower($1) == "port" { add($2) }
		tolower($1) == "listenaddress" {
			a = $2
			if (a ~ /^\[.*\]:[0-9]+$/) { sub(/^.*\]:/, "", a); add(a) }
			else if (a ~ /^[^:]+:[0-9]+$/) { sub(/^.*:/, "", a); add(a) }
		}' || true)"
	[ -n "$ports" ] || ports=22
	for port in $ports; do
		out="$(_state_lock_sshd_problems_port "$1" "$2" "$port")" || bad=1
		[ -n "$out" ] || continue
		if [ "$port" = 22 ]; then printf '%s\n' "$out"; else printf '%s\n' "$out" | sed "s/\$/ (port $port)/"; fi
	done
	return "$bad"
}

# shellcheck disable=SC2254 # the patterns of AllowUsers/AllowGroups are globs on purpose
_state_lock_sshd_problems_port() {
	local login="$1" addr="$2" lport="$3" conf effective bad=0 pat ok groups g grp glob=1
	# the patterns are split on spaces below and must never be expanded as file names of the current folder (review 3, p9)
	case "$-" in *f*) glob=0 ;; esac
	set -f
	conf="$(sshd -T -C "user=$login,host=localhost,addr=$addr,laddr=$addr,lport=$lport" 2>/dev/null || true)"
	effective="$(printf '%s\n' "$conf" | awk 'tolower($1) == "authorizedkeysfile" { $1 = ""; print }')"
	case " $effective " in
	*" $NEO_SSH_AUTH_DIR/%u "*) ;;
	*)
		printf 'sshd reads the keys of %s on %s from [%s], not from %s/%%u: an earlier sshd_config drop-in or a Match block wins over %s\n' \
			"$login" "$addr" "${effective# }" "$NEO_SSH_AUTH_DIR" "$NEO_SSHD_DROPIN"
		bad=1
		;;
	esac
	if ! printf '%s\n' "$conf" | awk 'tolower($1) == "pubkeyauthentication" && tolower($2) == "yes" { found = 1 } END { exit !found }'; then
		printf 'sshd has pubkeyauthentication off for %s on %s: no key opens ssh while the host is locked\n' "$login" "$addr"
		bad=1
	fi
	# AllowUsers: patterns (`user`, `user@host`, wildcards, !negation); the login user must match one and no negated one
	pat="$(printf '%s\n' "$conf" | awk 'tolower($1) == "allowusers" { $1 = ""; print }')"
	if [ -n "$pat" ]; then
		ok=0
		for g in $pat; do
			case "$g" in
			!*)
				case "$login" in ${g#!}) ok=-1 ;; esac
				;;
			*)
				[ "$ok" -ne 0 ] || case "$login" in ${g%%@*}) ok=1 ;; esac
				;;
			esac
		done
		if [ "$ok" -ne 1 ]; then
			printf 'sshd AllowUsers [%s] does not let %s in on %s\n' "${pat# }" "$login" "$addr"
			bad=1
		fi
	fi
	pat="$(printf '%s\n' "$conf" | awk 'tolower($1) == "allowgroups" { $1 = ""; print }')"
	if [ -n "$pat" ]; then
		ok=0
		groups="$(id -nG -- "$login" 2>/dev/null || true)"
		for g in $pat; do
			for grp in $groups; do
				case "$grp" in $g) ok=1 ;; esac
			done
		done
		if [ "$ok" -ne 1 ]; then
			printf 'sshd AllowGroups [%s] does not include a group of %s (%s) on %s\n' "${pat# }" "$login" "$groups" "$addr"
			bad=1
		fi
	fi
	# DenyUsers / DenyGroups: any pattern that matches the login user (or one of its groups) refuses it (review 3, p9)
	pat="$(printf '%s\n' "$conf" | awk 'tolower($1) == "denyusers" { $1 = ""; print }')"
	for g in $pat; do
		case "$login" in ${g%%@*})
			printf 'sshd DenyUsers [%s] refuses %s on %s\n' "${pat# }" "$login" "$addr"
			bad=1
			break
			;;
		esac
	done
	pat="$(printf '%s\n' "$conf" | awk 'tolower($1) == "denygroups" { $1 = ""; print }')"
	if [ -n "$pat" ]; then
		ok=0
		groups="$(id -nG -- "$login" 2>/dev/null || true)"
		for g in $pat; do
			for grp in $groups; do
				case "$grp" in $g) ok=1 ;; esac
			done
		done
		if [ "$ok" -eq 1 ]; then
			printf 'sshd DenyGroups [%s] refuses a group of %s (%s) on %s\n' "${pat# }" "$login" "$groups" "$addr"
			bad=1
		fi
	fi
	# AuthenticationMethods: a key alone must be enough (`any`, or an alternative that is exactly `publickey`)
	pat="$(printf '%s\n' "$conf" | awk 'tolower($1) == "authenticationmethods" { $1 = ""; print }')"
	if [ -n "$pat" ]; then
		case " $pat " in
		*" any "* | *" publickey "*) ;;
		*)
			printf 'sshd AuthenticationMethods [%s] does not let a key alone in for %s on %s\n' "${pat# }" "$login" "$addr"
			bad=1
			;;
		esac
	fi
	[ "$glob" -eq 0 ] || set +f
	return "$bad"
}

# What would lock the owner out after the next reboot, checked while the host is unlocked (stage 89 before it makes neo-locked.target
# the default target, verify.sh always; review I10). While locked the page and ssh are the only way in, and both depend on files on
# the readable root:
#   - sshd's effective AuthorizedKeysFile (`sshd -T`, for the login user: an earlier drop-in or a Match block can override ours while
#     `sshd -t` still passes) names /etc/ssh/authorized_keys/%u
#   - that key file exists, is not empty and holds a key ssh-keygen can read
#   - the lock page's certificate and key (/etc/neo/unlock-tls) exist, belong together and are valid for at least 7 more days
#   - /usr/sbin/cryptsetup exists: the opener runs it at every boot (cryptsetup-bin is not installed by anything else)
# Prints one line per problem; returns 1 when there is one. Nothing is changed.
state_lock_lockout_problems() {
	local root="${NEO_STATE_LOCK_ROOT:-}" login keys cert key bad=0 addr seen=
	login="${LOGIN_USER:-$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER 2>/dev/null || true)}"
	if [[ ! "$login" =~ ^[a-z_][a-z0-9_.-]*$ ]]; then
		printf 'no login user is known (NEO_LOGIN_USER in %s), so ssh while the host is locked cannot be checked\n' "$NEO_ENV_FILE"
		bad=1
	else
		# the loopback address, the LAN address of neo.env and the Tailscale address: a `Match Address` block can differ for each
		for addr in 127.0.0.1 "$(env_get "$NEO_ENV_FILE" NEO_LAN_IP 2>/dev/null || true)" "$(tailscale ip -4 2>/dev/null | head -n 1 || true)"; do
			[ -n "$addr" ] || continue
			case " $seen " in *" $addr "*) continue ;; esac
			seen="$seen $addr"
			state_lock_sshd_problems "$login" "$addr" || bad=1
		done
		keys="$root$NEO_SSH_AUTH_DIR/$login"
		if [ ! -s "$keys" ]; then
			printf '%s is missing or empty: no key opens ssh while the host is locked\n' "$NEO_SSH_AUTH_DIR/$login"
			bad=1
		elif ! ssh-keygen -l -f "$keys" >/dev/null 2>&1; then
			printf '%s holds no public key that ssh-keygen can read\n' "$NEO_SSH_AUTH_DIR/$login"
			bad=1
		fi
	fi
	# neo-unlock-open runs /usr/sbin/cryptsetup (apps/server/src/statelock/open.ts) at every boot; nothing else installs it (final review M2)
	if [ ! -x "$root/usr/sbin/cryptsetup" ]; then
		printf 'cryptsetup is not installed on the root (/usr/sbin/cryptsetup): the lock page and neo-unlock could not open the volume. Install it first: apt install cryptsetup-bin\n'
		bad=1
	fi
	cert="$root$NEO_UNLOCK_TLS_DIR/cert.pem"
	key="$root$NEO_UNLOCK_TLS_DIR/key.pem"
	if [ ! -s "$cert" ] || [ ! -s "$key" ]; then
		printf 'the lock page has no certificate yet (%s/cert.pem and key.pem): it does not start while the host is locked; neod copies it from Caddy after the panel name has a certificate\n' "$NEO_UNLOCK_TLS_DIR"
		bad=1
	elif ! openssl x509 -in "$cert" -noout -checkend 604800 >/dev/null 2>&1; then
		printf 'the lock page certificate %s/cert.pem is not a valid certificate or expires within 7 days\n' "$NEO_UNLOCK_TLS_DIR"
		bad=1
	else
		local pub_cert pub_key
		pub_cert="$(openssl x509 -in "$cert" -noout -pubkey 2>/dev/null || true)"
		pub_key="$(openssl pkey -in "$key" -pubout 2>/dev/null || true)"
		if [ -z "$pub_cert" ] || [ "$pub_cert" != "$pub_key" ]; then
			printf 'the lock page key %s/key.pem does not belong to the certificate cert.pem\n' "$NEO_UNLOCK_TLS_DIR"
			bad=1
		fi
	fi
	return "$bad"
}

# The recovery key and neo's recovery code live in $NEO_STATE_MOUNT/recovery on the volume (concern 1 of review 5): the folder is 0700
# root and every file in it 0600 root, none a link, so nothing below root (neo, the login user, the Files app) can read them. A host
# that has not been converted has no such folder: that is fine. Prints one line per finding; returns 1 when there is one.
# NEO_STATE_LOCK_OWNER (default root:root) is for the tests, which do not run as root.
# `<octal mode> <user>:<group>` of a path (GNU stat; the BSD form lets the tests run on a Mac).
file_mode_owner() {
	stat -c '%a %U:%G' "$1" 2>/dev/null || stat -f '%Lp %Su:%Sg' "$1"
}
state_lock_recovery_modes() {
	local dir="${NEO_STATE_LOCK_ROOT:-}$NEO_STATE_MOUNT/recovery" want="${NEO_STATE_LOCK_OWNER:-root:root}" f bad=0
	[ -e "$dir" ] || [ -L "$dir" ] || return 0
	if [ -L "$dir" ] || [ ! -d "$dir" ] || [ "$(file_mode_owner "$dir")" != "700 $want" ]; then
		printf '%s is not a folder of mode 0700 owned by %s\n' "$NEO_STATE_MOUNT/recovery" "$want"
		bad=1
	fi
	for f in "$dir"/* "$dir"/.[!.]*; do
		[ -e "$f" ] || [ -L "$f" ] || continue
		if [ -L "$f" ] || [ ! -f "$f" ] || [ "$(file_mode_owner "$f")" != "600 $want" ]; then
			printf '%s is not a plain file of mode 0600 owned by %s\n' "$NEO_STATE_MOUNT/recovery/${f##*/}" "$want"
			bad=1
		fi
	done
	return "$bad"
}

# What the root file system holds below the binds (review N4; verify.sh): every target of binds.list must be empty there, because a
# bind hides the root's content but does not remove it, and the plaintext (names of logs, NAS hosts, stacks, VMs) would stay on the
# readable disk. A read-only non-recursive bind of / shows the root as it is without the binds. A login while locked leaves wtmp,
# btmp, lastlog and faillog in /var/log, and a sandboxed unit its /var/tmp/systemd-private-* folder: they name no stack and are not
# findings. Neither is an empty folder at exactly a path that systemd-tmpfiles makes at every boot from the static configuration
# (a d/D/v/q/Q line with a plain path: /var/log/private, /root/.ssh, ...; review 3, p5): it appears at the first locked boot and names
# nothing. A file there, anything inside it, or any other empty folder (/var/lib/docker/volumes/<stack>_data is a name) is still a
# finding. Prints one line per finding (at most 3 per target); returns 1 when there is one.
state_lock_root_below_binds() {
	local root="${NEO_STATE_LOCK_ROOT:-}" view kind target below path rel n rc=0 tmpdirs tmplinks
	tmpdirs="$(systemd-tmpfiles --cat-config 2>/dev/null |
		awk '$1 ~ /^[dDvqQ][-+!=~^$]*$/ && $2 ~ /^\// && $2 !~ /[%*?[\\]/ { p = $2; sub(/\/+$/, "", p); print p }' || true)"
	# and a symlink at exactly a path of an L line (Debian: /var/log/README -> the systemd docs; E3b bug 9)
	tmplinks="$(systemd-tmpfiles --cat-config 2>/dev/null |
		awk '$1 ~ /^L[-+!=~^$]*$/ && $2 ~ /^\// && $2 !~ /[%*?[\\]/ { print $2 }' || true)"
	if [ -n "$root" ]; then
		view="$root"
	else
		view="$(mktemp -d)"
		if ! mount -o bind,ro / "$view" 2>/dev/null; then
			rmdir "$view" 2>/dev/null || true
			printf 'the root file system could not be looked at below the binds\n'
			return 1
		fi
	fi
	while read -r kind target; do
		case "$kind" in '' | '#'*) continue ;; esac
		below="$view$target"
		if [ "$kind" = file ]; then
			if [ -s "$below" ]; then
				printf '%s is not empty on the root file system, below its bind\n' "$target"
				rc=1
			fi
			continue
		fi
		[ -d "$below" ] || continue
		n=0
		while IFS= read -r path; do
			rel="$target${path#"$below"}"
			case "$rel" in
			/var/log/wtmp | /var/log/btmp | /var/log/lastlog | /var/log/faillog) continue ;;
			/var/tmp/systemd-private-*) continue ;;
			esac
			if [ -d "$path" ] && [ ! -L "$path" ] && [ -z "$(ls -A -- "$path" 2>/dev/null)" ] &&
				printf '%s\n' "$tmpdirs" | grep -qxF -- "$rel"; then
				continue
			fi
			if [ -L "$path" ] && printf '%s\n' "$tmplinks" | grep -qxF -- "$rel"; then
				continue
			fi
			n=$((n + 1))
			[ "$n" -gt 3 ] || printf '%s is on the root file system, below the bind of %s\n' "$rel" "$target"
			rc=1
		done < <(find "$below" -mindepth 1 -xdev 2>/dev/null)
		[ "$n" -le 3 ] || printf '... and %d more below the bind of %s\n' "$((n - 3))" "$target"
	done <"$HERE/state-lock/binds.list"
	if [ -z "$root" ]; then
		umount "$view" || rc=1
		rmdir "$view" 2>/dev/null || true
	fi
	return "$rc"
}

# True when the login user's own authorized_keys (without neo's terminal key) is not what the root copy holds: stage 58 copies it
# once, so a key added or revoked later is not in the copy that ssh uses while locked.
state_lock_ssh_keys_differ() {
	local root="${NEO_STATE_LOCK_ROOT:-}" login home src copy
	login="${LOGIN_USER:-$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER 2>/dev/null || true)}"
	[[ "$login" =~ ^[a-z_][a-z0-9_.-]*$ ]] || return 1
	home="$(getent passwd "$login" | cut -d: -f6)"
	src="$home/.ssh/authorized_keys"
	copy="$root$NEO_SSH_AUTH_DIR/$login"
	[ -f "$src" ] && [ -f "$copy" ] || return 1
	! diff -q <(grep -vF -- "$NEO_KEY_COMMENT" "$src" | grep -Ev '^[[:space:]]*$' | sort) <(grep -Ev '^[[:space:]]*$' "$copy" | sort) >/dev/null
}

# One rule for "this unit is installed": rewire.sh's (unit files only, not a <unit>.d folder; a masked or `bad` file is not installed; review 13, m-G)
state_lock_unit_installed() {
	declare -F neo_unit_installed >/dev/null 2>&1 || . "$HERE/state-lock/rewire.sh"
	neo_unit_installed "$1"
}

# One rule for "this unit still starts at boot": rewire.sh's (our own link in neo-unlocked.target.wants does not count; E3b bug 10)
state_lock_unit_enabled_for_boot() {
	declare -F neo_unit_enabled_for_boot >/dev/null 2>&1 || . "$HERE/state-lock/rewire.sh"
	neo_unit_enabled_for_boot "$1" "$HERE/state-lock/units.list"
}

# Units that are not in install/state-lock/units.list but pull a listed unit in (Wants=, Requires=, an enabled [Install] link;
# `systemctl list-dependencies --reverse`): at a locked boot they would start the listed unit, and with the drop-in that pulls
# neo-state-binds.service in, which waits for a volume that is not open (libvirt-guests.service did, review I6). Prints one
# "<dependent> wants <unit>" line each; returns 1 when there is one. neo-unlocked.target is the one dependent that is meant.
# True when <dep> only lists <unit> as PartOf= (stop and restart follow it, nothing is started): nfs-utils.service is that for rpc-statd.service,
# rpc-statd-notify.service and nfs-blkmap.service on Debian 13, and `systemctl list-dependencies --reverse` shows it (E3b bug 8).
state_lock_partof_only() { # dep unit
	case " $(systemctl show --value -p PartOf -- "$2" 2>/dev/null | tr '\n' ' ') " in *" $1 "*) ;; *) return 1 ;; esac
	case " $(systemctl show --value -p Wants -p Requires -p BindsTo -p Requisite -p Upholds -- "$1" 2>/dev/null | tr '\n' ' ') " in *" $2 "*) return 1 ;; esac
	return 0
}

state_lock_stray_dependents() {
	local unit flag dep bad=0 allowed
	allowed=" neo-unlocked.target $(awk '$1 !~ /^#/ && NF { printf "%s ", $1 }' "$HERE/state-lock/units.list") "
	while read -r unit flag; do
		case "$unit" in '' | '#'*) continue ;; esac
		state_lock_unit_installed "$unit" || continue
		while read -r dep; do
			dep="${dep#● }"
			{ [ -n "$dep" ] && [ "$dep" != "$unit" ]; } || continue
			case "$allowed" in *" $dep "*) continue ;; esac
			! state_lock_partof_only "$dep" "$unit" || continue
			printf '%s wants %s\n' "$dep" "$unit"
			bad=1
		done < <(systemctl list-dependencies --reverse --plain --no-pager -- "$unit" 2>/dev/null || true)
	done <"$HERE/state-lock/units.list"
	return "$bad"
}

# Where NFS keeps its rpc_pipefs. Debian's /etc/nfs.conf sets pipefs-directory to /run/rpc_pipefs, which is no bind target. A host whose
# nfs.conf lacks the line (a kept old conffile) gets /var/lib/nfs/rpc_pipefs: that mount is pulled in at the unlock without an order
# against the binds, mounts on the root's folder and is hidden by the bind of /var/lib/nfs (review 4, m1). Prints a line and returns 1
# when the directory lies at or below a bind target. Quiet without nfsconf (no nfs-common).
state_lock_pipefs_below_binds() {
	local dir kind target
	command -v nfsconf >/dev/null 2>&1 || return 0
	dir="$(nfsconf --get general pipefs-directory 2>/dev/null || true)"
	[ -n "$dir" ] || dir=/var/lib/nfs/rpc_pipefs
	while read -r kind target; do
		case "$kind" in '' | '#'*) continue ;; esac
		case "$dir/" in
		"$target"/*)
			printf 'NFS keeps rpc_pipefs in %s, below the bind of %s: set pipefs-directory=/run/rpc_pipefs in [general] of /etc/nfs.conf\n' "$dir" "$target"
			return 1
			;;
		esac
	done <"$HERE/state-lock/binds.list"
	return 0
}

# neo Drop's runtime folder, now and at every boot: the group neo-drop, the tmpfiles.d file, and the folder from it. Called by stage 50
# (before neo.service is installed or started: a unit that cannot find the folder is not the reason the panel may be down) and by
# stage 74, which is the same work again (it repairs a removed folder or one an earlier build left at neo:neo 0711). --create on an
# existing folder sets its mode and owner again. It needs the user neo (stage 20).
ensure_drop_runtime_folder() {
	getent group "$NEO_DROP_GROUP" >/dev/null || groupadd --system "$NEO_DROP_GROUP"
	install -d -m 0755 -o root -g root "${NEO_DROP_TMPFILES%/*}"
	install -m 0644 -o root -g root "$HERE/tmpfiles/neo-drop.conf" "$NEO_DROP_TMPFILES"
	systemd-tmpfiles --create "$NEO_DROP_TMPFILES"
}

# The same for the public sign-in's runtime folder (stage 50 and stage 74).
ensure_signin_runtime_folder() {
	getent group "$NEO_SIGNIN_GROUP" >/dev/null || groupadd --system "$NEO_SIGNIN_GROUP"
	install -d -m 0755 -o root -g root "${NEO_SIGNIN_TMPFILES%/*}"
	install -m 0644 -o root -g root "$HERE/tmpfiles/neo-signin.conf" "$NEO_SIGNIN_TMPFILES"
	systemd-tmpfiles --create "$NEO_SIGNIN_TMPFILES"
}

# A system account with its own group, no shell and no home (the gateway's users; stage 74 needs neo-caddy before stage 75 runs, because
# neo-drop-public.socket belongs to it). Safe to run again.
gateway_ensure_account() {
	local name="$1"
	getent group "$name" >/dev/null || groupadd --system "$name"
	if ! getent passwd "$name" >/dev/null; then
		useradd --system --gid "$name" --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$name"
	fi
}

# neo_link_release_node <release folder> <Node folder name, node-v26.15.0>: the Node a release runs on is part of the release:
# <release>/node is a link to ../../node-<version> (relative to /opt/neo/releases/<v>, so it holds under any root). /opt/neo/node is
# a fixed link to current/node, which makes every switch of `current` a switch of the Node too (stage 30 has the layout).
neo_link_release_node() {
	ln -sfn "../../$2" "$1/node.new"
	mv -T "$1/node.new" "$1/node"
}

# neo_release_matches <installed release folder> <release being installed>: true when the VERSION, app and web of the installed
# folder are the same files as the ones in the tree this installer came with (what stage 40 would copy). IMAGE_ID files are
# left out: stage 72 writes them into the installed app after the copy (the image a worker was built as). A missing path
# counts as a difference. Stage 40 uses it so that a folder of the same version but other content is never taken for the release.
neo_release_matches() {
	[ -d "$1" ] || return 1
	diff -rq -x IMAGE_ID "$1/VERSION" "$2/VERSION" >/dev/null 2>&1 || return 1
	diff -rq -x IMAGE_ID "$1/app" "$2/app" >/dev/null 2>&1 || return 1
	diff -rq -x IMAGE_ID "$1/web" "$2/web" >/dev/null 2>&1 || return 1
	# the neod command's files; an older release has none
	[ ! -e "$1/cli" ] && [ ! -e "$2/cli" ] || diff -rq "$1/cli" "$2/cli" >/dev/null 2>&1
}

# Removes the Node folders (/opt/neo/node-<version>, stage 30) that no release in /opt/neo/releases links to with its `node` link.
# Stage 40 runs it after it removed the old releases; the Node of `current` is a kept release's, and so stays.
neo_prune_nodes() {
	local keep dir name target
	keep=" "
	for dir in "$NEO_OPT"/releases/*/; do
		target="$(readlink "${dir%/}/node" || true)"
		[ -z "$target" ] || keep+="${target##*/} "
	done
	for dir in "$NEO_OPT"/node-v*/; do
		[ -d "$dir" ] || continue
		name="${dir%/}"
		name="${name##*/}"
		case "$keep" in *" $name "*) continue ;; esac
		log "removing the Node of no kept release: $name"
		rm -rf "${dir%/}"
	done
}

log() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

# Called before anything changes. A bridge change that was applied but not yet confirmed is not a finished install:
# while its rollback timer is armed this dies and says how long is left. When the marker is there but the timer is
# gone (the process that armed it was killed, or the host rebooted before the boot unit ran), the old network
# configuration is restored first, so the run starts from a known state.
net_pending_guard() {
	local pending="$NEO_NET_STATE/pending" deadline left backup
	[ -e "$pending" ] || return 0
	# A rollback that began and failed (rollback.sh leaves `rollback-failed`) is not a change that waits for confirmation,
	# even when a timer is still armed: it is restored again now, and neo-net-confirm would refuse it anyway.
	backup="$(sed -n 1p "$pending" 2>/dev/null || true)"
	# neo-net-rollback-budget covers the apply unit, neo-net-rollback the confirm window (apply.sh arms it before the other goes).
	if { [ -z "$backup" ] || [ ! -e "$backup/rollback-failed" ]; } &&
		{ systemctl is-active --quiet neo-net-rollback.timer || systemctl is-active --quiet neo-net-rollback-budget.timer; }; then
		deadline="$(sed -n 2p "$pending")"
		[[ "$deadline" =~ ^[0-9]+$ ]] || deadline=0
		left=$((deadline - $(date +%s)))
		[ "$left" -ge 0 ] || left=0
		die "a bridge change is waiting for confirmation ($left s left before the old network configuration comes back). Run sudo neo-net-confirm from a new ssh session to keep it, or let it roll back, then run install.sh again."
	fi
	warn "an earlier bridge change was never confirmed and its rollback timer is gone, or its rollback did not finish: restoring the old network configuration first"
	"$NEO_NET_LIB/rollback.sh" --pending || die "could not restore the old network configuration; see $NEO_NET_STATE and journalctl -u neo-net-rollback"
}

# Called before anything changes. neo's service user is called `neo` (no login, home /var/lib/neo). A person's login
# account that already has that name must not be taken over: the stages would keep it as "the service user" and give
# it neo's directories. A re-run of the installer finds the service user it made (shell nologin or false) and goes on.
neo_account_guard() {
	local entry shell home
	entry="$(getent passwd "$NEO_USER" || true)"
	[ -n "$entry" ] || return 0
	shell="${entry##*:}"
	home="${entry%:*}"
	home="${home##*:}"
	case "$shell" in
	/usr/sbin/nologin | /sbin/nologin | /bin/false | /usr/bin/false) return 0 ;;
	# A worker's service user has /bin/sh (sshd needs a shell to run the forced command of box 1, stage 59), and still the state folder as home.
	/bin/sh) if neo_is_worker && [ "$home" = "$NEO_STATE" ]; then return 0; fi ;;
	esac
	die "an account named $NEO_USER already exists and can log in (shell ${shell:-/bin/sh}, home $home), but neod uses that name for its service user, which has no login. Nothing was changed.
Rename the account, then run the installer again. As root, with the account logged out (replace NEWNAME with the login name you want):
  usermod -l NEWNAME -d /home/NEWNAME -m $NEO_USER
  groupmod -n NEWNAME $NEO_USER
(-d and -m move the home directory $home to /home/NEWNAME; leave them out to keep it where it is.) When you set up a new host, choose a login name other than $NEO_USER."
}

# ---- the worker role (second box) ----

# Whether this host is a worker. During an install it is the role the run resolved (NEO_INSTALL_ROLE, set by neo_role_resolve);
# anywhere else (verify.sh, uninstall.sh, the update scripts) it is the one recorded in neo.env. A panel host has no NEO_ROLE line.
neo_is_worker() {
	case "${NEO_INSTALL_ROLE:-}" in
	worker) return 0 ;;
	panel) return 1 ;;
	esac
	[ -r "$NEO_ENV_FILE" ] && [ "$(env_get "$NEO_ENV_FILE" NEO_ROLE)" = worker ]
}

# neo_role_resolve <requested role: empty, panel or worker>: sets NEO_INSTALL_ROLE for this run. The role of a host is written once
# (NEO_ROLE=worker in neo.env; a panel host has no line): another role than the recorded one stops the run, before anything changes.
# With no role asked for, the host keeps the one it has (a fresh host is a panel). Never changes a file.
neo_role_resolve() {
	local want="$1" have=
	case "$want" in '' | panel | worker) ;; *) die "--role must be panel or worker, got: $want" ;; esac
	if [ -e "$NEO_ENV_FILE" ] && [ "$(env_get "$NEO_ENV_FILE" NEO_ROLE)" = worker ]; then
		have=worker
	elif [ -e "$NEO_ENV_FILE" ] || [ -e "$NEO_UNIT" ]; then
		have=panel
	fi
	if [ -n "$want" ] && [ -n "$have" ] && [ "$want" != "$have" ]; then
		die "this host is installed with the role $have (the role is written once, see $NEO_ENV_FILE), and --role $want was asked for. Nothing was changed. To change the role, uninstall neod first (uninstall.sh) and install again."
	fi
	NEO_INSTALL_ROLE="${want:-${have:-panel}}"
}

# neo_worker_docker_choice <install dir of this run>: settles NO_DOCKER for a run that the updater started on a worker. The updater
# that is running is the previous release's: one from before a worker had Docker passes --no-docker because no docker command is
# there, which is not the owner's choice. The choice of a worker is NEO_DOCKER in neo.env (0: the owner said no; none: it gets
# Docker now). A run by hand keeps the flags as they are.
neo_worker_docker_choice() {
	neo_is_worker || return 0
	[ "$1" = "$NEO_STAGED_INSTALL" ] || return 0
	local record=''
	[ ! -r "$NEO_ENV_FILE" ] || record="$(env_get "$NEO_ENV_FILE" NEO_DOCKER)"
	case "$record" in
	'') NO_DOCKER=0 ;;
	0) NO_DOCKER=1 ;;
	esac
}

# neo_stage_runs <stage file or number>: whether this run executes the stage. A worker runs a short list of stages (the panel's
# stages, the gateway, DNS, Drop, cloudflared, the state lock, the NAS and the terminal key of the panel have no place on it; stage
# 59 takes over what 60 does for the login user; of stage 63 it gets smartmontools only, the rest of the stage returns early). Every
# other host runs all stages except 59. A new stage is not run by a worker
# until it is listed here.
neo_stage_runs() {
	local number="${1##*/}"
	number="${number%%-*}"
	if neo_is_worker; then
		case "$number" in 10 | 20 | 30 | 40 | 59 | 62 | 63 | 65 | 66 | 67 | 69 | 70 | 72 | 78) return 0 ;; esac
		return 1
	fi
	[ "$number" != 59 ]
}

# The key types and shape the agent key file accepts: ssh-ed25519 only, no comment, no option.
NEO_AGENT_ED25519_RE='^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$'

# neo_agent_keys_read <file>: reads the file of --agent-keys (what box 1 hands the installer) into NEO_AGENT_FROM (the addresses box 1
# connects from, comma separated), NEO_AGENT_KEY (its control key) and NEO_AGENT_TERMINAL_KEY (its terminal key, may be empty).
# The file has one entry per line: `from ADDRESS[,ADDRESS...]`, `agent ssh-ed25519 KEY`, `terminal ssh-ed25519 KEY`; blank lines and lines
# that start with # are ignored. The installer writes the key options itself, so the file cannot carry any: anything else is refused.
neo_agent_keys_read() {
	local file="$1" line kw rest address
	local -a addresses
	NEO_AGENT_FROM=''
	NEO_AGENT_KEY=''
	NEO_AGENT_TERMINAL_KEY=''
	[ -f "$file" ] && [ -r "$file" ] || die "--agent-keys: no readable file at $file"
	[ "$(wc -c <"$file")" -le 4096 ] || die "--agent-keys: $file is larger than 4 KiB"
	while IFS= read -r line || [ -n "$line" ]; do
		line="${line%$'\r'}"
		case "$line" in '' | '#'*) continue ;; esac
		kw="${line%% *}"
		rest="${line#* }"
		[ "$rest" != "$line" ] || die "--agent-keys: a line of $file has no value (line starts with: ${line:0:12})"
		case "$kw" in
		from)
			[ -z "$NEO_AGENT_FROM" ] || die "--agent-keys: $file has more than one from line"
			IFS=, read -ra addresses <<<"$rest"
			[ "${#addresses[@]}" -ge 1 ] && [ "${#addresses[@]}" -le 8 ] || die "--agent-keys: the from line of $file needs 1 to 8 addresses"
			for address in "${addresses[@]}"; do
				is_ip_literal "$address" || die "--agent-keys: the from line of $file lists something that is not an IP address: $address"
			done
			NEO_AGENT_FROM="$rest"
			;;
		agent)
			[ -z "$NEO_AGENT_KEY" ] || die "--agent-keys: $file has more than one agent line"
			[[ "$rest" =~ $NEO_AGENT_ED25519_RE ]] || die "--agent-keys: the agent line of $file is not a plain ssh-ed25519 public key (no options, no comment)"
			NEO_AGENT_KEY="$rest"
			;;
		terminal)
			[ -z "$NEO_AGENT_TERMINAL_KEY" ] || die "--agent-keys: $file has more than one terminal line"
			[[ "$rest" =~ $NEO_AGENT_ED25519_RE ]] || die "--agent-keys: the terminal line of $file is not a plain ssh-ed25519 public key (no options, no comment)"
			NEO_AGENT_TERMINAL_KEY="$rest"
			;;
		*) die "--agent-keys: $file has a line that is not from, agent or terminal (line starts with: ${line:0:12})" ;;
		esac
	done <"$file"
	[ -n "$NEO_AGENT_FROM" ] || die "--agent-keys: $file has no from line (the address box 1 connects from)"
	[ -n "$NEO_AGENT_KEY" ] || die "--agent-keys: $file has no agent line"
}

# The text of /etc/neo/ssh/agent.keys for NEO_AGENT_FROM and NEO_AGENT_KEY: one line, restricted to the addresses of box 1. (restrict takes
# away the terminal, every forward, the agent, X11 and ~/.ssh/rc; sshd's ForceCommand holds even if this line were wrong.)
neo_agent_keys_text() {
	printf '# Written by the neo installer (stage 59): box 1'"'"'s control key. Root'"'"'s; the agent runs as %s and cannot change this file.\n' "$NEO_USER"
	printf 'restrict,from="%s" %s %s\n' "$NEO_AGENT_FROM" "$NEO_AGENT_KEY" "$NEO_AGENT_KEY_COMMENT"
}

# The text of /etc/neo/ssh/terminal.keys: box 1's terminal key (a shell as the login user, from box 1 only), or no key at all.
neo_terminal_keys_text() {
	printf '# Written by the neo installer (stage 59): box 1'"'"'s terminal key for the login user. Root'"'"'s; delete the line to switch the terminal off.\n'
	[ -z "${NEO_AGENT_TERMINAL_KEY:-}" ] || printf '%s,from="%s" %s %s\n' "$NEO_BOX_TERMINAL_OPTIONS" "$NEO_AGENT_FROM" "$NEO_AGENT_TERMINAL_KEY" "$NEO_BOX_TERMINAL_COMMENT"
}

# The addresses (comma separated) the installed agent.keys lets box 1 connect from, empty when there is no such line.
neo_agent_keys_installed_from() {
	[ -f "$NEO_AGENT_KEYS" ] || return 0
	sed -n 's/^restrict,from="\([^"]*\)" ssh-ed25519 [A-Za-z0-9+\/]* '"$NEO_AGENT_KEY_COMMENT"'$/\1/p' "$NEO_AGENT_KEYS" | head -n 1
}

# neo_agent_dropin_text <login user>: the sshd drop-in of a worker. For neo only the agent's key file, the forced command, no terminal, no
# forwarding, no password; for the login user the normal key files plus terminal.keys. `Match all` ends the blocks, so nothing after the
# include is caught in them.
neo_agent_dropin_text() {
	cat <<EOF
# Written by the neo installer (stage 59, worker role); it is written again at every install. Box 1's control key logs in as $NEO_USER
# and runs the agent, nothing else; a box 1 that is gone without closing the connection is noticed within a minute.
Match User $NEO_USER
	AuthorizedKeysFile $NEO_AGENT_KEYS
	AuthorizedKeysCommand none
	AuthenticationMethods publickey
	PasswordAuthentication no
	KbdInteractiveAuthentication no
	ForceCommand $NEO_AGENT_BIN
	PermitTTY no
	PermitUserRC no
	AllowAgentForwarding no
	AllowTcpForwarding no
	AllowStreamLocalForwarding no
	GatewayPorts no
	X11Forwarding no
	PermitTunnel no
	ClientAliveInterval 15
	ClientAliveCountMax 4
# Box 1's terminal key opens a shell as the login user, next to the keys of that user.
Match User $1
	AuthorizedKeysFile .ssh/authorized_keys .ssh/authorized_keys2 $NEO_TERMINAL_KEYS
Match all
EOF
}

# The value of KEY in an env file, empty when there is none. Of two lines the last counts, as systemd reads the file.
env_get() {
	local line
	line="$(grep "^$2=" "$1" | tail -n 1 || true)"
	printf '%s' "${line#"$2="}"
}

# Whether NEO_FEATURES of neo.env has the feature $1. A hand-written value may be quoted or have blanks: systemd and neo read
# NEO_FEATURES="home, memory" as home,memory.
neo_feature_on() {
	local features
	features="$(env_get "$NEO_ENV_FILE" NEO_FEATURES)"
	case ",${features//[\"\' ]/}," in *",$1,"*) return 0 ;; esac
	return 1
}

# Appends KEY=VALUE unless the file already has a KEY line. A value that is there is never changed.
env_add_missing() {
	local file="$1" key="$2" value="$3"
	if grep -q "^$key=" "$file"; then
		return 0
	fi
	if [ -s "$file" ] && [ -n "$(tail -c1 "$file")" ]; then
		echo >>"$file"
	fi
	printf '%s=%s\n' "$key" "$value" >>"$file"
	NEO_RESTART=1
}

# Sets KEY=VALUE, replacing an earlier KEY line. A restart is flagged only when the value changes.
env_set() {
	local file="$1" key="$2" value="$3"
	if grep -q "^$key=" "$file"; then
		[ "$(env_get "$file" "$key")" != "$value" ] || return 0
		sed -i "/^$key=/d" "$file"
	fi
	env_add_missing "$file" "$key" "$value"
}

# Removes the KEY line, if any. Rewrites the file in place (cat >, so its owner and mode stay) and flags a restart only when
# a line was removed.
env_unset() {
	local file="$1" key="$2" tmp
	grep -q "^$key=" "$file" || return 0
	tmp="$(mktemp)"
	grep -v "^$key=" "$file" >"$tmp" || true
	cat "$tmp" >"$file"
	rm -f "$tmp"
	NEO_RESTART=1
}

# True when $1 is an IPv4 or IPv6 address literal (0.0.0.0 and :: included).
is_ip_literal() {
	local ip="$1" part
	local -a parts
	if [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
		IFS=. read -ra parts <<<"$ip"
		for part in "${parts[@]}"; do
			[ "$((10#$part))" -le 255 ] || return 1
		done
		return 0
	fi
	# IPv6: hex groups of up to four digits, at most one "::", eight groups unless "::" stands for the missing ones.
	[[ "$ip" =~ ^[0-9a-fA-F:]+$ && "$ip" == *:*:* && "$ip" != *:::* ]] || return 1
	[[ "${ip/::/}" != *::* ]] || return 1
	IFS=: read -ra parts <<<"$ip"
	[ "${#parts[@]}" -le 8 ] || return 1
	for part in "${parts[@]}"; do
		[ "${#part}" -le 4 ] || return 1
	done
	[[ "$ip" == *::* ]] || [ "${#parts[@]}" -eq 8 ]
}

# This host's main IPv4 address (the source address of the default route), or empty.
primary_ip() {
	local ip
	ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }' || true)"
	if [ -z "$ip" ]; then
		ip="$(hostname -I 2>/dev/null | awk '{ print $1 }' || true)"
	fi
	printf '%s' "$ip"
}

# Where neo-server answers on this host, from neo.env.
local_url() {
	local bind port
	bind="$(env_get "$NEO_ENV_FILE" NEO_BIND)"
	port="$(env_get "$NEO_ENV_FILE" NEO_PORT)"
	case "$bind" in
	'' | 0.0.0.0 | ::) bind=127.0.0.1 ;;
	*:*) bind="[$bind]" ;;
	esac
	printf 'http://%s:%s' "$bind" "${port:-8080}"
}

# ---- IPv4 networks (Docker address plan checks) ----

# The address of a dotted quad as an integer; empty output and status 1 when it is not one.
ip4_to_int() {
	local a b c d
	[[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
	a=$((10#${BASH_REMATCH[1]})) b=$((10#${BASH_REMATCH[2]})) c=$((10#${BASH_REMATCH[3]})) d=$((10#${BASH_REMATCH[4]}))
	[ "$a" -le 255 ] && [ "$b" -le 255 ] && [ "$c" -le 255 ] && [ "$d" -le 255 ] || return 1
	echo $(((a << 24) | (b << 16) | (c << 8) | d))
}

# True when $1 is an IPv4 network in CIDR form with a prefix of 8 to 30 and no host bits set.
cidr_valid() {
	local ip bits start size
	[[ "$1" =~ ^([0-9.]+)/([0-9]{1,2})$ ]] || return 1
	bits=$((10#${BASH_REMATCH[2]}))
	[ "$bits" -ge 8 ] && [ "$bits" -le 30 ] || return 1
	ip="$(ip4_to_int "${BASH_REMATCH[1]}")" || return 1
	size=$((1 << (32 - bits)))
	start=$((ip / size * size))
	[ "$start" -eq "$ip" ]
}

# Prints "first last" (integers) of a valid CIDR.
cidr_range() {
	local ip bits size
	ip="$(ip4_to_int "${1%/*}")" || return 1
	bits=$((10#${1#*/}))
	size=$((1 << (32 - bits)))
	echo "$ip $((ip + size - 1))"
}

# True when the two networks share an address.
cidr_overlaps() {
	local a0 a1 b0 b1
	read -r a0 a1 < <(cidr_range "$1") || return 1
	read -r b0 b1 < <(cidr_range "$2") || return 1
	[ "$a0" -le "$b1" ] && [ "$b0" -le "$a1" ]
}

# The address of a network plus $2 (default 1), as a dotted quad: the gateway of a Docker network.
cidr_host() {
	local first n=${2:-1}
	read -r first _ < <(cidr_range "$1")
	n=$((first + n))
	printf '%d.%d.%d.%d' $((n >> 24 & 255)) $((n >> 16 & 255)) $((n >> 8 & 255)) $((n & 255))
}

# The networks the host routes to, one "CIDR device" per line, without the ones Docker itself made (docker0, br-*,
# neo-proxy: they are ours and move with the daemon) and without local, broadcast and default entries.
host_networks() {
	ip -4 route show table all 2>/dev/null | awk '
		$1 ~ /^(local|broadcast|multicast|anycast|unreachable|blackhole|prohibit|throw|default)$/ { next }
		$1 !~ /\// { next }
		{ dev = "?"; for (i = 1; i < NF; i++) if ($i == "dev") dev = $(i + 1)
		  if (dev == "docker0" || dev == "neo-proxy" || dev ~ /^br-/) next
		  print $1, dev }' | sort -u
}

# True when $1 is a version >= $2 (dotted numbers; sort -V orders them).
version_ge() {
	[ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n1)" = "$2" ]
}

# libvirtd may not open a hardware watchdog (review m-5). libvirt's own look at a volume (a pool refresh, vol-dumpxml) opens,
# read-only, the file that a qcow2-looking first block names as its backing file, and refuses a character device only after it has
# opened it (seen on the dev target: libvirt 11.3 opened a device node named there three times). A guest writes any first block into
# its raw disk, and box 1 writes the volumes of a second box, so they can name /dev/watchdog: the open arms the watchdog, the close
# without its magic character leaves it running, and the box resets a little later. libvirtd never needs a host watchdog (QEMU
# emulates the guest's own), so the local part of its AppArmor profile denies them. Adds the rule to $1 (the local include of the
# profile) unless it is there; returns 0 when it added it, 1 when nothing changed.
LIBVIRTD_WATCHDOG_RULE='deny /dev/watchdog* rw,'
libvirtd_deny_watchdog() {
	local file="$1"
	if [ -f "$file" ] && grep -qxF "  $LIBVIRTD_WATCHDOG_RULE" "$file"; then
		return 1
	fi
	# a file whose last line has no newline: the rule starts on a line of its own
	if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then printf '\n' >>"$file"; fi
	printf '%s\n%s\n' "  # neod: no host watchdog (an image header that libvirt probes could name one)" "  $LIBVIRTD_WATCHDOG_RULE" >>"$file"
	return 0
}

# Whether the rule above protects this host, as one word (stage 65 warns and verify.sh reports on anything but "enforced"):
#   no-profile    Debian's AppArmor profile of libvirtd is not installed ($1/usr.sbin.libvirtd)
#   rule-missing  the profile is there, its local include lacks the rule
#   no-include    the profile does not include its local part (edited by hand), so the rule is not in it
#   disabled     the owner switched the profile off ($1/disable/usr.sbin.libvirtd)
#   apparmor-off  the kernel runs no AppArmor ($2/profiles is missing: not enabled, or a container on a kernel without it)
#   not-enforced  AppArmor runs, but no profile of libvirtd is loaded in enforce mode
#   not-confined  the profile is loaded, but the running libvirtd started before it was (a profile attaches when a program starts)
#   enforced      the rule is in the profile, the profile is loaded in enforce mode, and a running libvirtd runs under it
# $1 is /etc/apparmor.d, $2 /sys/kernel/security/apparmor and $3 the AppArmor label file of the running libvirtd ("none": not running)
# unless given (tests). The loaded policy itself cannot be read back, so "enforced" also needs stage 65's reload after the rule was
# written (it reloads on every run).
libvirtd_watchdog_state() {
	local etc="${1:-/etc/apparmor.d}" sec="${2:-/sys/kernel/security/apparmor}" label="${3:-}" name pid
	if [ -z "$label" ]; then
		pid="$(pidof libvirtd 2>/dev/null | cut -d' ' -f1)" || true
		label=none
		[ -n "$pid" ] && label="/proc/$pid/attr/current"
	fi
	if [ ! -f "$etc/usr.sbin.libvirtd" ]; then
		echo no-profile
	elif ! grep -qxF "  $LIBVIRTD_WATCHDOG_RULE" "$etc/local/usr.sbin.libvirtd" 2>/dev/null; then
		echo rule-missing
	elif ! grep -Eq '^[[:space:]]*#?include[[:space:]]+(if[[:space:]]+exists[[:space:]]+)?<local/usr\.sbin\.libvirtd>' "$etc/usr.sbin.libvirtd"; then
		echo no-include
	elif [ -e "$etc/disable/usr.sbin.libvirtd" ]; then
		echo disabled
	elif [ ! -r "$sec/profiles" ]; then
		echo apparmor-off
	else
		name="$(sed -n 's/^[[:space:]]*profile[[:space:]]\{1,\}\([^[:space:]]\{1,\}\).*/\1/p' "$etc/usr.sbin.libvirtd" | head -n1)"
		name="${name:-libvirtd}"
		if ! grep -qxF "$name (enforce)" "$sec/profiles"; then
			echo not-enforced
		elif [ "$label" != none ] && [ "$(tr -d '\0' <"$label" 2>/dev/null)" != "$name (enforce)" ]; then
			echo not-confined
		else
			echo enforced
		fi
	fi
}

# What a state of libvirtd_watchdog_state means for the owner, in one sentence (the installer's warning and verify.sh's line).
libvirtd_watchdog_why() {
	case "$1" in
	no-profile) echo "libvirtd's AppArmor profile /etc/apparmor.d/usr.sbin.libvirtd is missing (it comes with the package libvirt-daemon; reinstall it and run the installer again)" ;;
	rule-missing) echo "the deny rule is missing from /etc/apparmor.d/local/usr.sbin.libvirtd (run the installer again)" ;;
	no-include) echo "/etc/apparmor.d/usr.sbin.libvirtd does not include <local/usr.sbin.libvirtd>, so the deny rule is not part of it (put the include line back)" ;;
	disabled) echo "libvirtd's AppArmor profile is switched off (/etc/apparmor.d/disable/usr.sbin.libvirtd)" ;;
	apparmor-off) echo "AppArmor is not running on this kernel (apparmor=1 security=apparmor on the kernel command line)" ;;
	not-enforced) if command -v apparmor_parser >/dev/null 2>&1; then
		echo "libvirtd's AppArmor profile is not loaded in enforce mode (aa-status; apparmor_parser -r /etc/apparmor.d/usr.sbin.libvirtd)"
	else
		echo "the package apparmor is not installed, so no profile is loaded (install it and run the installer again; it loads the AppArmor profiles of this host at boot, which also changes how the machines run)"
	fi ;;
	not-confined) echo "the running libvirtd started before its AppArmor profile was loaded (it applies after systemctl restart libvirtd, or the next boot)" ;;
	*) echo "$1" ;;
	esac
}
