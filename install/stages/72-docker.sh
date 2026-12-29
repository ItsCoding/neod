# shellcheck shell=bash disable=SC2034
# Stage 72: Docker for stacks. Docker Engine and the Compose plugin (an existing install is used as it is, if new
# enough), neo's daemon settings merged into daemon.json without touching an owner's key, the network neo-proxy, the
# NEO-DOCKER firewall chain (bridged and NAT VMs keep the LAN, containers are kept off it) and the stack folders.
# neo ends up in the group docker, which is root-equivalent on this host (spec 4.1).
#
# A worker (second box) runs it too, without what belongs to the panel: the neo.service drop-in, restic (its volumes are not backed
# up yet) and the two worker images.
#
# --no-docker leaves all of it out. Runs after stage 70 (it reads NEO_BRIDGE) and before the service starts.

if [ "$NO_DOCKER" -eq 1 ]; then
	log "docker skipped (--no-docker)"
	# A worker records the choice: later updates read it (update/lib.sh, neo_worker_docker_choice). NEO_DOCKER=1 stays only while that
	# Docker is there, so that a run by hand with --no-docker takes nothing from a box that uses it.
	if neo_is_worker && ! { [ "$(env_get "$NEO_ENV_FILE" NEO_DOCKER)" = 1 ] && command -v docker >/dev/null 2>&1; }; then
		if [ "$(env_get "$NEO_ENV_FILE" NEO_DOCKER)" != 0 ]; then
			env_unset "$NEO_ENV_FILE" NEO_DOCKER # rewritten in place: owner and mode of neo.env stay
			env_add_missing "$NEO_ENV_FILE" NEO_DOCKER 0
		fi
		# Stage 20 of an earlier run (rolled back, or before Docker was removed) may have joined the group, and verify.sh refuses it
		# without NEO_DOCKER=1: left there, every later update would roll back.
		if [[ " $(id -nG "$NEO_USER") " == *" docker "* ]]; then gpasswd -d "$NEO_USER" docker >/dev/null; fi
	fi
	return 0
fi

docker_node="$NEO_OPT/node/bin/node"
docker_changed=0

# ---- the address plan: neo.env wins over a flag (like every other key), a flag over the default ----
docker_pick() {
	local key="$1" flag="$2" default="$3" have
	have="$(env_get "$NEO_ENV_FILE" "$key")"
	if [ -n "$have" ]; then
		if [ -n "$flag" ] && [ "$flag" != "$have" ]; then
			warn "$key stays $have as in $NEO_ENV_FILE; the flag asked for $flag. Edit the file to change it (and see docs: networks of existing stacks keep their addresses)."
		fi
		printf '%s' "$have"
	elif [ -n "$flag" ]; then
		printf '%s' "$flag"
	else
		printf '%s' "$default"
	fi
}
docker_pool="$(docker_pick NEO_DOCKER_POOL "$DOCKER_POOL_ARG" "$NEO_DOCKER_POOL_DEFAULT")"
docker_proxy="$(docker_pick NEO_DOCKER_PROXY_SUBNET "$DOCKER_PROXY_ARG" "$NEO_DOCKER_PROXY_DEFAULT")"
docker_lan="$(docker_pick NEO_DOCKER_LAN_SUBNET "$DOCKER_LAN_ARG" "$NEO_DOCKER_LAN_DEFAULT")"

cidr_valid "$docker_pool" || die "--docker-pool must be an IPv4 network such as $NEO_DOCKER_POOL_DEFAULT (prefix 8 to 30, no host bits), got: $docker_pool"
cidr_valid "$docker_proxy" || die "--docker-proxy-subnet must be an IPv4 network such as $NEO_DOCKER_PROXY_DEFAULT (prefix 8 to 30, no host bits), got: $docker_proxy"
cidr_valid "$docker_lan" || die "--docker-lan-subnet must be an IPv4 network such as $NEO_DOCKER_LAN_DEFAULT (prefix 8 to 30, no host bits), got: $docker_lan"
if cidr_overlaps "$docker_pool" "$docker_proxy"; then die "--docker-pool $docker_pool and --docker-proxy-subnet $docker_proxy overlap"; fi
if cidr_overlaps "$docker_pool" "$docker_lan"; then die "--docker-pool $docker_pool and --docker-lan-subnet $docker_lan overlap"; fi
if cidr_overlaps "$docker_proxy" "$docker_lan"; then die "--docker-proxy-subnet $docker_proxy and --docker-lan-subnet $docker_lan overlap"; fi

# None of the three may overlap a network this host already routes to (the LAN, br0, Tailscale, a VPN, libvirt's NAT):
# a container address that is also a LAN address answers for the wrong machine.
while read -r net dev; do
	[ -n "$net" ] || continue
	for pair in "--docker-pool:$docker_pool" "--docker-proxy-subnet:$docker_proxy" "--docker-lan-subnet:$docker_lan"; do
		if cidr_overlaps "${pair#*:}" "$net"; then
			die "${pair#*:} (${pair%%:*}) overlaps the network $net on $dev. Pick another range with ${pair%%:*} CIDR."
		fi
	done
done < <(host_networks)
# Tailscale's CGNAT range even when the interface is not up yet.
for pair in "--docker-pool:$docker_pool" "--docker-proxy-subnet:$docker_proxy" "--docker-lan-subnet:$docker_lan"; do
	if cidr_overlaps "${pair#*:}" 100.64.0.0/10; then
		die "${pair#*:} (${pair%%:*}) overlaps Tailscale's range 100.64.0.0/10. Pick another range with ${pair%%:*} CIDR."
	fi
done

# ---- Docker Engine and Compose ----
docker_server_version() {
	docker version --format '{{.Server.Version}}' 2>/dev/null | head -n 1 || true
}
docker_compose_version() {
	local v
	v="$(docker compose version --short 2>/dev/null | head -n 1 || true)"
	printf '%s' "${v#v}"
}
docker_wait_ready() {
	local deadline=$((SECONDS + 90))
	until docker info >/dev/null 2>&1; do
		[ "$SECONDS" -lt "$deadline" ] || die "docker did not answer within 90 s; see: journalctl -u docker.service"
		sleep 1
	done
}

# Adds neo's keys to daemon.json. Prints "changed" or "unchanged"; dies with the conflict named when the owner's file
# cannot work with neo (exit 4 of the helper). A file that was not there is created.
docker_merge_daemon_json() {
	local out
	install -d -m 0755 -o root -g root /etc/docker
	out="$("$docker_node" "$HERE/docker/merge-daemon-json.mjs" /etc/docker/daemon.json "$HERE/docker/daemon.neo.json" \
		--pool "$docker_pool" --proxy "$docker_proxy" --lan "$docker_lan" 2>&1)" || die "$out"
	printf '%s' "$out"
}

# Puts neo's firewall script, its settings and the unit in place and (re)applies the rules when anything changed. On a
# fresh host this runs BEFORE the docker package, whose postinst starts dockerd: Docker may switch the FORWARD policy to
# DROP at that moment, and the rules must already keep bridged VMs on the LAN. It runs again after Docker is up, when the
# default bridge's subnet is known.
docker_install_firewall() {
	local docker0_subnet docker_lan_if fw_changed fw_env_new
	# The rules are iptables rules. Debian 13 does not ship the package (docker-ce pulls it in, after this runs on a fresh
	# host): without it the script cannot apply anything, and it refuses to say it did.
	if ! command -v iptables >/dev/null 2>&1; then
		log "installing iptables (the NEO-DOCKER rules need it)"
		DEBIAN_FRONTEND=noninteractive apt-get update -qq
		DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends iptables
	fi
	docker0_subnet="$(docker network inspect bridge --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null || true)"
	# Docker does not answer: what it said the last time
	cidr_valid "$docker0_subnet" || docker0_subnet="$(sed -n 's/^POOLS="\([^ "]*\) .*/\1/p' "$NEO_DOCKER_FW_ENV" 2>/dev/null || true)"
	cidr_valid "$docker0_subnet" || docker0_subnet=172.17.0.0/16
	if [ "$(env_get "$NEO_ENV_FILE" NEO_BRIDGE)" = br0 ]; then
		docker_lan_if=br0
	else
		docker_lan_if="$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }')"
	fi
	[ -n "$docker_lan_if" ] || die "this host has no default route, so the LAN interface cannot be named for the Docker firewall; set up the network first"

	install -d -m 0755 -o root -g root "$NEO_DOCKER_LIB"
	fw_changed=0
	if ! cmp -s "$HERE/docker/neo-docker-firewall.sh" "$NEO_DOCKER_LIB/neo-docker-firewall.sh"; then
		install -m 0755 -o root -g root "$HERE/docker/neo-docker-firewall.sh" "$NEO_DOCKER_LIB/neo-docker-firewall.sh"
		fw_changed=1
	fi
	# Puts Docker's store on a data disk in place before containerd starts, once the owner moved it there (Disk > Drives). Nothing runs it before.
	if ! cmp -s "$HERE/docker/neo-docker-store.sh" "$NEO_DOCKER_LIB/neo-docker-store.sh"; then
		install -m 0755 -o root -g root "$HERE/docker/neo-docker-store.sh" "$NEO_DOCKER_LIB/neo-docker-store.sh.new"
		mv -f "$NEO_DOCKER_LIB/neo-docker-store.sh.new" "$NEO_DOCKER_LIB/neo-docker-store.sh"
	fi
	fw_env_new="$NEO_DOCKER_FW_ENV.new"
	cat >"$fw_env_new" <<EOF
# Written by neo's installer (stage 72); read by neo-docker-firewall.sh. Edit the installer flags, not this file.
LAN_IF=$docker_lan_if
POOLS="$docker0_subnet $docker_pool $docker_proxy"
LAN_ALLOWED=$docker_lan
PRIVATE_DST="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10"
EOF
	chmod 0644 "$fw_env_new"
	if ! cmp -s "$fw_env_new" "$NEO_DOCKER_FW_ENV"; then
		mv -f "$fw_env_new" "$NEO_DOCKER_FW_ENV"
		fw_changed=1
	else
		rm -f "$fw_env_new"
	fi
	if ! cmp -s "$HERE/units/neo-docker-firewall.service" "$NEO_DOCKER_FW_UNIT"; then
		install -m 0644 -o root -g root "$HERE/units/neo-docker-firewall.service" "$NEO_DOCKER_FW_UNIT"
		systemctl daemon-reload
		fw_changed=1
	fi
	systemctl enable --quiet neo-docker-firewall.service
	# Files and unit unchanged is not enough: the rules themselves must be in the kernel (the first run on a fresh host
	# came before Docker, and a restart of the host or of Docker could have emptied the chains).
	if ! iptables -S DOCKER-USER 2>/dev/null | sed -n 2p | grep -qx -- '-A DOCKER-USER -j NEO-DOCKER' \
		|| ! iptables -S NEO-DOCKER >/dev/null 2>&1; then
		fw_changed=1
	fi
	if [ "$fw_changed" -eq 1 ] || ! systemctl is-active --quiet neo-docker-firewall.service; then
		systemctl restart neo-docker-firewall.service
		docker_changed=1
		log "the NEO-DOCKER firewall rules are in place (LAN interface $docker_lan_if)"
	fi
}

docker_install_packages() {
	local tmp want have fpr arch
	export DEBIAN_FRONTEND=noninteractive
	if ! command -v gpg >/dev/null 2>&1; then
		apt-get update -qq
		apt-get install -y -qq --no-install-recommends gnupg
	fi
	# A fresh directory under a root-only parent, like the virtio-win download: nobody else can plant a link or win a race.
	install -d -m 0700 -o root -g root /var/cache/neo-install
	rm -rf /var/cache/neo-install/docker-key.*
	tmp="$(mktemp -d /var/cache/neo-install/docker-key.XXXXXX)"
	if ! curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --max-time 120 -o "$tmp/gpg" https://download.docker.com/linux/debian/gpg; then
		rm -rf "$tmp"
		die "could not download Docker's signing key from https://download.docker.com/linux/debian/gpg (re-run when the network works)"
	fi
	# Both checks happen before apt is told to trust the file.
	want="$(awk '$2 == "gpg" { print $1 }' "$HERE/docker/docker-apt-key.sha256")"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "install/docker/docker-apt-key.sha256 has no hash"
	have="$(sha256sum "$tmp/gpg" | awk '{ print $1 }')"
	if [ "$have" != "$want" ]; then
		rm -rf "$tmp"
		die "Docker's signing key does not match its pinned SHA-256 (got $have, want $want); nothing was installed"
	fi
	fpr="$(gpg --batch --show-keys --with-colons "$tmp/gpg" | awk -F: '$1 == "pub" { seen = 1; next } seen && $1 == "fpr" { print $10; exit }')"
	if [ "$fpr" != "$NEO_DOCKER_KEY_FPR" ]; then
		rm -rf "$tmp"
		die "Docker's signing key has the fingerprint '$fpr', expected $NEO_DOCKER_KEY_FPR; nothing was installed"
	fi
	install -d -m 0755 -o root -g root /etc/apt/keyrings
	install -m 0644 -o root -g root "$tmp/gpg" /etc/apt/keyrings/docker.asc
	rm -rf "$tmp"
	arch="$(dpkg --print-architecture)"
	cat >/etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/debian
Suites: trixie
Components: stable
Architectures: $arch
Signed-By: /etc/apt/keyrings/docker.asc
EOF
	chmod 0644 /etc/apt/sources.list.d/docker.sources
	log "installing Docker Engine and Compose from Docker's apt repository"
	apt-get update -qq
	apt-get install -y -qq --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin git openssh-client
	docker_changed=1
}

docker_daemon_json_state=unchanged
# The owner has Docker's images on a data disk and that is not connected: Docker does not start, and an update of neod must not be undone for it.
# Everything that only writes files is done; what has to ask Docker is left out.
docker_away=""
if command -v docker >/dev/null 2>&1 && ! docker info >/dev/null 2>&1; then docker_away="$(docker_store_away)" || docker_away=""; fi
if [ -n "$docker_away" ]; then
	warn "Docker does not run: its images are on the data disk at /srv/disks/$docker_away, which is not connected or does not work. This goes on without the steps that need Docker. Once the disk is back, neod starts Docker; then run the installer again if a page about Docker says that something is missing."
	docker_daemon_json_state="$(docker_merge_daemon_json)"
elif command -v docker >/dev/null 2>&1; then
	# A worker may hold machines on br0, and a Docker that somebody else installed has no rules of neod yet: they go in before
	# anything here starts or restarts its daemon (a start may set the FORWARD policy to DROP), also when the run stops below.
	if neo_is_worker; then docker_install_firewall; fi
	docker_version="$(docker_server_version)"
	if [ -z "$docker_version" ]; then
		# The command is there, the daemon is not answering: it may only be stopped.
		systemctl start docker.service 2>/dev/null || true
		docker_wait_ready
		docker_version="$(docker_server_version)"
	fi
	docker_compose="$(docker_compose_version)"
	if [ -z "$docker_version" ] || ! version_ge "$docker_version" "$NEO_DOCKER_MIN_VERSION" \
		|| [ -z "$docker_compose" ] || ! version_ge "$docker_compose" "$NEO_COMPOSE_MIN_VERSION"; then
		die "Docker ${docker_version:-unknown} is too old (need $NEO_DOCKER_MIN_VERSION and Compose $NEO_COMPOSE_MIN_VERSION). Upgrade it or remove it and re-run."
	fi
	docker_daemon_json_state="$(docker_merge_daemon_json)"
	if [ "$docker_daemon_json_state" = changed ]; then
		log "daemon.json: added neod's settings; restarting docker"
		systemctl restart docker.service
		docker_changed=1
	fi
else
	# Fresh: the settings go in before the package starts the daemon for the first time.
	docker_daemon_json_state="$(docker_merge_daemon_json)"
	docker_install_firewall
	docker_install_packages
fi
systemctl enable --quiet docker.service
if [ -z "$docker_away" ]; then
	systemctl is-active --quiet docker.service || systemctl start docker.service
	docker_wait_ready
fi

# neo's rules are iptables rules: refuse the pure nftables firewall backend (Docker 29 can run it).
docker_info_json="$(docker info --format '{{json .}}' 2>/dev/null || true)"
if [[ "$docker_info_json" =~ \"FirewallBackend\":\{\"Driver\":\"([^\"]*)\" ]]; then
	case "${BASH_REMATCH[1]}" in
	nftables*) die "Docker uses the nftables firewall backend (${BASH_REMATCH[1]}); neod's NEO-DOCKER rules need the iptables backend. Remove \"firewall-backend\" from /etc/docker/daemon.json (or set it to iptables) and restart docker." ;;
	esac
fi

# ---- groups ----
# neo talks to the Docker socket (root-equivalent, see spec 4.1). /srv/stacks belongs to the group neo-stacks, whose members
# are neo and the login user. The login user is NOT put in group neo: that group owns the socket of the root helper and
# other neo-only things, and a member could talk to the helper.
if [[ " $(id -nG "$NEO_USER") " != *" docker "* ]]; then
	usermod -aG docker "$NEO_USER"
	NEO_RESTART=1
	docker_changed=1
	log "added $NEO_USER to the group docker"
fi
getent group "$NEO_STACKS_GROUP" >/dev/null || groupadd --system "$NEO_STACKS_GROUP"
if [[ " $(id -nG "$NEO_USER") " != *" $NEO_STACKS_GROUP "* ]]; then
	usermod -aG "$NEO_STACKS_GROUP" "$NEO_USER"
	NEO_RESTART=1
	docker_changed=1
	log "added $NEO_USER to the group $NEO_STACKS_GROUP"
fi
docker_login_user="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)"
if [ -n "$docker_login_user" ] && getent passwd "$docker_login_user" >/dev/null; then
	if [[ " $(id -nG "$docker_login_user") " != *" $NEO_STACKS_GROUP "* ]]; then
		usermod -aG "$NEO_STACKS_GROUP" "$docker_login_user"
		docker_changed=1
		log "added $docker_login_user to the group $NEO_STACKS_GROUP (to edit $NEO_STACKS_DIR; applies at the next login)"
	fi
fi
# An earlier build of this stage put the login user in group neo, which opens the root helper's socket to them. A login
# user that has changed since (stage 60 allows that) is not in neo.env any more, so every login account (uid >= 1000,
# the system accounts of neo's services are below) that is a member of neo but not through its primary group is removed.
IFS=, read -r -a neo_group_members <<<"$(getent group "$NEO_USER" | cut -d: -f4)"
for member in "${neo_group_members[@]}"; do
	[ -n "$member" ] && [ "$member" != "$NEO_USER" ] || continue
	[ "$(id -u "$member" 2>/dev/null || echo 0)" -ge 1000 ] || continue
	[ "$(id -gn "$member")" != "$NEO_USER" ] || continue
	gpasswd -d "$member" "$NEO_USER" >/dev/null || warn "could not remove $member from the group $NEO_USER; do it by hand: gpasswd -d $member $NEO_USER"
	docker_changed=1
	log "removed $member from the group $NEO_USER (it owns the helper socket)"
done

# ---- folders ----
install -d -m 2775 -o root -g "$NEO_STACKS_GROUP" "$NEO_STACKS_DIR"
chgrp "$NEO_STACKS_GROUP" "$NEO_STACKS_DIR"
chmod 2775 "$NEO_STACKS_DIR"
# The App Store's folders for the owner's files (legacy: the owner's files live in the home folder, docs/storage-order.md).
# A fresh install does not make this folder. One that is there is handled as before: what is there is the owner's and is left
# as it is, except an empty folder of root's: nobody's data (on an encrypted host the state lock's binds make one before this
# stage).
if [ -e "$NEO_DATA_DIR" ] || [ -L "$NEO_DATA_DIR" ]; then
	if [ -d "$NEO_DATA_DIR" ] && [ ! -L "$NEO_DATA_DIR" ] && [ "$(stat -c %u:%g "$NEO_DATA_DIR")" = 0:0 ] &&
		[ -z "$(ls -A "$NEO_DATA_DIR")" ]; then
		install -d -m 2775 -o root -g "$NEO_STACKS_GROUP" "$NEO_DATA_DIR"
		chgrp "$NEO_STACKS_GROUP" "$NEO_DATA_DIR"
		chmod 2775 "$NEO_DATA_DIR"
	elif [ -L "$NEO_DATA_DIR" ] || [ ! -d "$NEO_DATA_DIR" ] || [ "$(stat -L -c '%G %a' "$NEO_DATA_DIR")" != "$NEO_STACKS_GROUP 2775" ]; then
		warn "$NEO_DATA_DIR is already there and is left as it is. neod may not be able to make folders in it: the App Store's New folder then fails, and an app's folder below it is made by Docker for root. To let neod write there: chgrp $NEO_STACKS_GROUP $NEO_DATA_DIR && chmod 2775 $NEO_DATA_DIR"
	fi
fi
install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_STACKS_STATE" "$NEO_DOCKER_STATE"

# ---- neo-proxy ----
docker_proxy_gw="$(cidr_host "$docker_proxy" 1)"
if [ -n "$docker_away" ]; then
	:
elif docker network inspect neo-proxy >/dev/null 2>&1; then
	have_subnet="$(docker network inspect neo-proxy --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}')"
	have_internal="$(docker network inspect neo-proxy --format '{{.Internal}}')"
	if [ "$have_subnet" != "$docker_proxy" ] || [ "$have_internal" != true ]; then
		die "the Docker network neo-proxy exists with subnet $have_subnet (internal: $have_internal), but neod needs $docker_proxy and internal. Remove it (docker network rm neo-proxy) after stopping what uses it, or pass --docker-proxy-subnet $have_subnet."
	fi
else
	docker network create --driver bridge --internal --subnet "$docker_proxy" --gateway "$docker_proxy_gw" \
		-o com.docker.network.bridge.name=neo-proxy --label dev.neo.managed=1 neo-proxy >/dev/null
	docker_changed=1
	log "created the Docker network neo-proxy ($docker_proxy)"
fi

# ---- the firewall: NEO-DOCKER in DOCKER-USER ----
docker_install_firewall

# ---- neo.service: the stack folder and Docker's config directory (a drop-in, so --no-docker hosts are unchanged) ----
# A worker has no neo.service.
if ! neo_is_worker; then
	install -d -m 0755 -o root -g root "$NEO_DOCKER_DROPIN_DIR"
	dropin_new="$NEO_DOCKER_DROPIN.new"
	cat >"$dropin_new" <<EOF
# Written by neo's installer (stage 72). neo-server writes stacks below $NEO_STACKS_DIR; docker runs with its own config directory.
[Service]
ReadWritePaths=$NEO_STACKS_DIR
Environment=DOCKER_CONFIG=$NEO_DOCKER_STATE
EOF
	chmod 0644 "$dropin_new"
	if ! cmp -s "$dropin_new" "$NEO_DOCKER_DROPIN"; then
		mv -f "$dropin_new" "$NEO_DOCKER_DROPIN"
		systemctl daemon-reload
		NEO_RESTART=1
		docker_changed=1
	else
		rm -f "$dropin_new"
	fi
fi

# ---- neo.env ----
env_set "$NEO_ENV_FILE" NEO_DOCKER 1
env_add_missing "$NEO_ENV_FILE" NEO_DOCKER_PROXY_SUBNET "$docker_proxy"
env_add_missing "$NEO_ENV_FILE" NEO_DOCKER_LAN_SUBNET "$docker_lan"
env_add_missing "$NEO_ENV_FILE" NEO_DOCKER_POOL "$docker_pool"
docker_lan_ip="$(primary_ip)"
# neo reads NEO_LAN_IP when it starts (direct ports, LAN publishing): a changed address needs a restart. The value is
# static, so a DHCP change is only picked up by running the installer again; keep a DHCP reservation for the NIC.
if [ -n "$docker_lan_ip" ] && [ "$(env_get "$NEO_ENV_FILE" NEO_LAN_IP)" != "$docker_lan_ip" ]; then
	env_set "$NEO_ENV_FILE" NEO_LAN_IP "$docker_lan_ip"
	NEO_RESTART=1
fi
# ---- restic for backups of volumes and stack folders (4.4): the image pinned by digest, pulled now when the network allows ----
restic_image="$(awk '$0 !~ /^#/ && NF { print $1; exit }' "$HERE/restic.image")"
[[ "$restic_image" =~ ^[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]] || die "install/restic.image has no image pinned by digest"
if ! neo_is_worker; then env_set "$NEO_ENV_FILE" NEO_RESTIC_IMAGE "$restic_image"; fi
chown root:"$NEO_USER" "$NEO_ENV_FILE"
chmod 0640 "$NEO_ENV_FILE"
if ! neo_is_worker && [ -z "$docker_away" ] && ! docker image inspect "$restic_image" >/dev/null 2>&1; then
	if docker pull --quiet "$restic_image" >/dev/null 2>&1; then
		log "pulled the restic image for Docker backups"
		docker_changed=1
	else
		warn "could not pull $restic_image now; Docker backups pull it at the first backup (or re-run the installer with a network)"
	fi
fi

# ---- the Google Photos import folder (its own section, like the iCloud folder below: tests/unit-scripts/takeout-stage.test.ts runs it alone) ----
# The Takeout files (uploaded by the owner, only ever read by neo) and neo's copy of the photos live below it. Same rules as the
# iCloud folder: not made on a fresh install (legacy), handed over when it is an empty folder of root's (the state lock binds an
# empty one first), an owner's folder or a link is left as it is.
if [ -L "$NEO_TAKEOUT_DIR" ]; then
	warn "$NEO_TAKEOUT_DIR is a symbolic link and stays as it is: the Google Photos import on this host needs a real folder that $NEO_USER can write"
elif [ ! -e "$NEO_TAKEOUT_DIR" ]; then
	# legacy: a fresh install does not make it (the files live in the home folder or on the Home share, docs/storage-order.md)
	:
elif [ -d "$NEO_TAKEOUT_DIR" ] && [ "$(stat -c %u:%g "$NEO_TAKEOUT_DIR")" = 0:0 ] && [ -z "$(find "$NEO_TAKEOUT_DIR" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
	chown "$NEO_USER:$NEO_STACKS_GROUP" "$NEO_TAKEOUT_DIR"
	chmod 2750 "$NEO_TAKEOUT_DIR"
elif [ ! -d "$NEO_TAKEOUT_DIR" ] || [ "$(stat -c '%U:%G %a' "$NEO_TAKEOUT_DIR")" != "$NEO_USER:$NEO_STACKS_GROUP 2750" ]; then
	warn "$NEO_TAKEOUT_DIR is already there and is left as it is. neod may not be able to make folders in it. To let neod write there: chown $NEO_USER:$NEO_STACKS_GROUP $NEO_TAKEOUT_DIR && chmod 2750 $NEO_TAKEOUT_DIR"
fi

# ---- the iCloud archive folder (its own section: tests/unit-scripts/data-folder-stage.test.ts runs the folders section alone) ----
# /srv is root's: neo can only make archive folders below a folder that is its own. Not made on a fresh install (legacy: the
# archive goes to the home folder or the Home share, docs/storage-order.md); handed over when it is an empty folder of root's
# (the state lock binds an empty one first); an owner's folder, or a link, is left as it is.
if [ -L "$NEO_ICLOUD_DIR" ]; then
	warn "$NEO_ICLOUD_DIR is a symbolic link and stays as it is: iCloud archives on this host need a real folder that $NEO_USER can write"
elif [ ! -e "$NEO_ICLOUD_DIR" ]; then
	# legacy: a fresh install does not make it (the files live in the home folder or on the Home share, docs/storage-order.md)
	:
elif [ -d "$NEO_ICLOUD_DIR" ] && [ "$(stat -c %u:%g "$NEO_ICLOUD_DIR")" = 0:0 ] && [ -z "$(find "$NEO_ICLOUD_DIR" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
	chown "$NEO_USER:$NEO_STACKS_GROUP" "$NEO_ICLOUD_DIR"
	chmod 2750 "$NEO_ICLOUD_DIR"
elif [ ! -d "$NEO_ICLOUD_DIR" ] || [ "$(stat -c '%U:%G %a' "$NEO_ICLOUD_DIR")" != "$NEO_USER:$NEO_STACKS_GROUP 2750" ]; then
	# the same rule as $NEO_DATA_DIR: what is there stays, and the owner is told what neo needs
	warn "$NEO_ICLOUD_DIR is already there and is left as it is. neod may not be able to make archive folders in it. To let neod write there: chown $NEO_USER:$NEO_STACKS_GROUP $NEO_ICLOUD_DIR && chmod 2750 $NEO_ICLOUD_DIR"
fi

# ---- the iCloud worker and the Google Photos import worker: built here from the release (base image by digest, hashed packages), tagged by content ----
# Two workers: the iCloud worker (it is handed the Apple password) and the Google Photos import worker (it reads untrusted
# Takeout archives). Each has its own folder, name and label; the logic is one function, called per worker below. The variables
# wi_* are the function's own and are read by the helpers it calls (bash's dynamic scope).

# The IDs that the installed releases recorded: the images they run by. A release that is kept (a rollback target, a run
# that started before this update) keeps its image: nothing below removes one of these.
worker_pinned() {
	cat "$NEO_OPT"/releases/*/app/"$wi_folder"/IMAGE_ID 2>/dev/null | grep -Ex 'sha256:[0-9a-f]{64}' | sort -u || true
}

# An update that did not change the worker's folder does not build it again: a new ID would make every run that spans the
# update, and a rollback to a kept release, look for an image that is gone. An ID recorded by a release is reused when Docker
# still has that image and the image says that neo built it for this very tag (a label set at the build). The ID comes from
# a file of the installer, never from the name, which anybody with Docker rights can move; an image from before the label
# existed does not match and is built once.
worker_reusable() {
	local have label want file
	for file in "$wi_src/IMAGE_ID" "$NEO_OPT"/releases/*/app/"$wi_folder"/IMAGE_ID; do
		[ -f "$file" ] || continue
		want="$(tr -d '[:space:]' <"$file")"
		[[ "$want" =~ ^sha256:[0-9a-f]{64}$ ]] || continue
		have="$(docker image inspect --format '{{.Id}} {{index .Config.Labels "'"$wi_label"'"}}' "$want" 2>/dev/null)" || continue
		[ "${have%% *}" = "$want" ] || continue
		label="${have#* }"
		if [ "$label" = "$wi_tag" ]; then
			printf '%s' "$want"
			return 0
		fi
	done
	return 1
}

# What stays: every pinned image, and any image a container runs (docker refuses to remove it). The rest is removed: the
# workers of releases that are gone, and the ones that lost their name to a newer build.
worker_prune() {
	local pinned id ref
	pinned="$(worker_pinned)"
	while read -r id ref; do
		[ -n "$id" ] || continue
		grep -qxF "$id" <<<"$pinned" && continue
		docker image rm "$ref" >/dev/null 2>&1 || true
	done < <(docker image ls --no-trunc --format '{{.ID}} {{.Repository}}:{{.Tag}}' "local/$wi_name" 2>/dev/null | grep -v ':<none>$' || true)
	while read -r id; do
		[ -n "$id" ] || continue
		grep -qxF "$id" <<<"$pinned" && continue
		docker image rm "$id" >/dev/null 2>&1 || true
	done < <(docker image ls --no-trunc --filter dangling=true --filter "label=$wi_label" --format '{{.ID}}' 2>/dev/null || true)
}

# An image that a kept release runs gets a name of its own, `local/<worker>:kept-<ID>`, that no build takes: a new build of
# the same tag moves the tag, and a nameless image is one that `docker image prune` removes. This runs BEFORE the build (the
# image is named while it still has its tag, so there is no moment without a name) and again after it.
worker_keep_names() {
	local id names
	while read -r id; do
		[ -n "$id" ] || continue
		names="$(docker image inspect --format '{{join .RepoTags " "}}' "$id" 2>/dev/null)" || continue
		[[ " $names " == *" local/$wi_name:kept-${id#sha256:} "* ]] ||
			docker tag "$id" "local/$wi_name:kept-${id#sha256:}" >/dev/null 2>&1 || true
	done < <(worker_pinned)
	return 0
}

# worker_image <folder below app/> <image name> <label> <what it is called in messages> <what its first run is called>
# The installed release's folder, not the unpacked tarball's ($HERE/..): that one is gone after a self-update, and the server
# reads the ID from the folder next to its own code (<release>/app/<folder>, apps/server/src/backups/worker-image.ts).
worker_image() {
	local wi_folder="$1" wi_name="$2" wi_label="$3" wi_what="$4" wi_first="$5"
	local wi_src="$NEO_OPT/releases/$VERSION/app/$wi_folder"
	local wi_tag wi_ref wi_iid wi_id wi_built
	[ -f "$wi_src/IMAGE_TAG" ] || return 0
	wi_tag="$(tr -d '[:space:]' <"$wi_src/IMAGE_TAG")"
	[[ "$wi_tag" =~ ^[0-9a-f]{12}$ ]] || die "app/$wi_folder/IMAGE_TAG is not an image tag"
	wi_ref="local/$wi_name:$wi_tag"
	# neo runs the worker by the ID of the image built here, never by the name: the ID is written next to the tag, in the
	# release (root's, so neo and its stacks cannot change it). It comes from the build itself (--iidfile), not from a lookup
	# by the tag, which anybody with Docker rights can move between the build and the lookup.
	wi_iid="$(mktemp)"
	wi_id=""
	wi_built=0
	if wi_id="$(worker_reusable)"; then
		:
	elif worker_keep_names && docker build --quiet --iidfile "$wi_iid" --label "$wi_label=$wi_tag" --tag "$wi_ref" "$wi_src" >/dev/null 2>&1 &&
		wi_id="$(tr -d '[:space:]' <"$wi_iid")" && [[ "$wi_id" =~ ^sha256:[0-9a-f]{64}$ ]]; then
		wi_built=1
	else
		wi_id=""
		warn "could not build the $wi_what image now (it needs Docker Hub and PyPI); neod builds it at the first $wi_first"
	fi
	if [ -n "$wi_id" ]; then
		if [ "$(cat "$wi_src/IMAGE_ID" 2>/dev/null)" != "$wi_id" ]; then
			printf '%s\n' "$wi_id" >"$wi_src/IMAGE_ID.tmp"
			chmod 0644 "$wi_src/IMAGE_ID.tmp"
			mv -f "$wi_src/IMAGE_ID.tmp" "$wi_src/IMAGE_ID"
			docker_changed=1
		fi
		if [ "$wi_built" -eq 1 ]; then
			log "built the $wi_what image"
			docker_changed=1
		else
			log "the $wi_what image is unchanged ($wi_id); not built again"
		fi
		worker_keep_names
		worker_prune
	fi
	rm -f "$wi_iid"
}

# Both belong to the panel's Backups: a second box has neither (NEO_INSTALL_ROLE is the role of this run, see neo_role_resolve).
if [ "${NEO_INSTALL_ROLE:-}" != worker ] && [ -z "$docker_away" ]; then
	worker_image icloud neo-icloud neo.icloud.tag "iCloud worker" "iCloud run"
	worker_image takeout neo-takeout neo.takeout.tag "Google Photos import worker" "import"
fi

if [ "$docker_changed" -eq 0 ]; then
	log "docker: no change"
fi
