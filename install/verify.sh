#!/usr/bin/env bash
# Checks an installed neo from the inside and prints a pass/fail table. Run as root. Exit 0 only when every check passed.
# It reads; it changes nothing and never prints a secret (only file modes and owners are looked at).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

PASSED=0
FAILED=0

pass() {
	PASSED=$((PASSED + 1))
	printf 'PASS  %s\n' "$1"
}
fail() {
	FAILED=$((FAILED + 1))
	printf 'FAIL  %s: %s\n' "$1" "$2"
}

# A finding that is shown but does not count as failed.
warn_check() {
	printf 'WARN  %s\n' "$1"
}
info() {
	printf 'INFO  %s\n' "$1"
}

# check <name> <fact when it fails> <command...>
check() {
	local name="$1" fact="$2"
	shift 2
	if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name" "$fact"; fi
}

# libvirtd may not open a host watchdog (libvirtd_watchdog_state in lib.sh). A missing rule is a failure of the installer; a host
# where AppArmor does not confine libvirtd (not installed, off, a container) still works, so that is a warning that says why. verify.sh
# calls it without arguments (the host's own folders); a test passes two folders of its own.
# shellcheck disable=SC2120
libvirtd_watchdog_verify() {
	local state
	state="$(libvirtd_watchdog_state "$@")"
	case "$state" in
	enforced) pass "libvirtd may not open a host watchdog (AppArmor, enforce mode)" ;;
	rule-missing) fail "libvirtd may not open a host watchdog" "$(libvirtd_watchdog_why "$state")" ;;
	*) warn_check "libvirtd may open a host watchdog that a disk image's header names: $(libvirtd_watchdog_why "$state")" ;;
	esac
}

# smartmontools (stage 63, both roles): what reads the health of a drive. Optional, so never a failure.
smartctl_verify() {
	if [ -x /usr/sbin/smartctl ]; then
		pass "drives: smartctl is installed (Disk > Drives reads the health of the drives)"
	else
		info "drives: smartctl is not installed, so Disk > Drives shows no drive health (run install.sh again, or: apt-get install smartmontools)"
	fi
}

# Where neo-helper keeps the UEFI and TPM files a step removes or replaces (TPM keys: root alone; stage 65 makes it).
kept_firmware_verify() {
	check "/var/lib/libvirt/neo-firmware is 0700 root:root (neod keeps the UEFI and TPM files it replaces there)" \
		"missing, or wrong mode or owner: run install.sh again (stage 65 makes it)" mode_is /var/lib/libvirt/neo-firmware 700 root:root
}

# mode_is <path> <octal mode> <owner:group>
mode_is() {
	[ "$(stat -c '%a %U:%G' "$1")" = "$2 $3" ]
}

# The folder of iCloud archives on this host: the installer makes it (or an owner's own folder stays), never a link.
icloud_dir_is_neos() {
	[ -d "$NEO_ICLOUD_DIR" ] && [ ! -L "$NEO_ICLOUD_DIR" ] && setsid --wait runuser -u "$NEO_USER" -- test -w "$NEO_ICLOUD_DIR"
}

# A fresh install does not make this folder (legacy: docs/storage-order.md), so an absent one is not checked. One that is there and
# that neo cannot write (the owner's own, or a link: stage 72 left it as it is and said so) is a warning: failing here would fail
# every install and update of a host whose owner keeps /srv/icloud.
icloud_dir_verify() {
	[ -e "$NEO_ICLOUD_DIR" ] || [ -L "$NEO_ICLOUD_DIR" ] || return 0
	if icloud_dir_is_neos; then
		check "$NEO_ICLOUD_DIR is a folder (not a link) that $NEO_USER can write (iCloud archives)" "missing" icloud_dir_is_neos
	else
		warn_check "$NEO_ICLOUD_DIR is a link or was there before neod and is left as it is: $NEO_USER cannot write in it, so iCloud archives on this host cannot be made. To let neod write there: chown $NEO_USER:$NEO_STACKS_GROUP $NEO_ICLOUD_DIR && chmod 2750 $NEO_ICLOUD_DIR"
	fi
}

# The folder of the Google Photos import on this host (the Takeout files and neo's copy): the same rules as the iCloud folder.
takeout_dir_is_neos() {
	[ -d "$NEO_TAKEOUT_DIR" ] && [ ! -L "$NEO_TAKEOUT_DIR" ] && setsid --wait runuser -u "$NEO_USER" -- test -w "$NEO_TAKEOUT_DIR"
}

takeout_dir_verify() {
	[ -e "$NEO_TAKEOUT_DIR" ] || [ -L "$NEO_TAKEOUT_DIR" ] || return 0
	if takeout_dir_is_neos; then
		check "$NEO_TAKEOUT_DIR is a folder (not a link) that $NEO_USER can write (Google Photos import)" "missing" takeout_dir_is_neos
	else
		warn_check "$NEO_TAKEOUT_DIR is a link or was there before neod and is left as it is: $NEO_USER cannot write in it, so the Google Photos import on this host cannot make its folders. To let neod write there: chown $NEO_USER:$NEO_STACKS_GROUP $NEO_TAKEOUT_DIR && chmod 2750 $NEO_TAKEOUT_DIR"
	fi
}

# The login user's own folders in the home folder (stage 73): Documents, Downloads and Pictures (a link to a folder is fine: the user
# may have one), and ~/.neo with deploy, logs and uploads (plain folders of that user). They are a convenience ("neod works without
# them"): stage 73 only warns when it cannot make them and leaves a link, a folder of somebody else's or a home folder it cannot
# write as it is. So this says the same, as warnings, and never fails: failing here would fail every install and self-update of a
# host whose owner moved ~/.neo behind a link or whose home folder is on a root-squash NFS. A mode other than 0700 on ~/.neo or
# below is said too: the installer never touches what exists.
home_neo_dir_ok() {
	[ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %U "$1")" = "$2" ]
}
home_folders_verify() {
	local user="$1" home name
	home="$(getent passwd "$user" 2>/dev/null | cut -d: -f6 || true)"
	[ -n "$home" ] && [ -d "$home" ] || return 0
	if [ -L "$home" ] || [ "$(stat -c %U "$home")" != "$user" ]; then
		warn_check "the home folder $home is a link or not owned by $user: stage 73 made no folders in it (Documents, Downloads, Pictures, ~/.neo) and neod works without them"
		return 0
	fi
	for name in Documents Downloads Pictures; do
		if [ -d "$home/$name" ]; then
			pass "$home/$name is there (a folder, or a link to one)"
		else
			warn_check "$home/$name is not there: stage 73 makes it when it can; neod works without it"
		fi
	done
	if ! home_neo_dir_ok "$home/.neo" "$user"; then
		warn_check "$home/.neo is missing, a link or somebody else's: stage 73 leaves it as it is, so the deploy, logs and uploads folders below it are not used; neod works without them"
		return 0
	fi
	for name in "" /deploy /logs /uploads; do
		if home_neo_dir_ok "$home/.neo$name" "$user"; then
			pass "$home/.neo$name is a plain folder of $user"
			if [ "$(stat -c %a "$home/.neo$name")" != 700 ]; then
				warn_check "$home/.neo$name has mode $(stat -c %a "$home/.neo$name"), not 700: it was there before neod and is left as it is. Make it private: chmod 700 $home/.neo$name"
			fi
		else
			warn_check "$home/.neo$name is missing, a link or somebody else's: stage 73 leaves it as it is; neod works without it"
		fi
	done
}

worker_image_exists() {
	[[ "$1" =~ ^sha256:[0-9a-f]{64}$ ]] && docker image inspect --format '{{.Id}}' "$1" >/dev/null 2>&1
}

# A worker (the iCloud worker, the Google Photos import worker) runs by the image ID that its release recorded (stage 72). The
# installed release's image must be in Docker (a host where the build could not run, with no network, has no ID file yet: said,
# neo builds it at the first run). The image of every other release that is kept either exists, or is said: rolling back to that
# release leaves the worker without its image until the installer runs again (stage 72 builds it).
# worker_image_verify <folder below app/> <what it is called> <what its first run is called>
worker_image_verify() {
	local folder="$1" what="$2" first="$3" current file id release
	current="$(readlink -f "$NEO_OPT/current" 2>/dev/null || true)"
	if [ -f "$current/app/$folder/IMAGE_ID" ]; then
		id="$(tr -d '[:space:]' <"$current/app/$folder/IMAGE_ID")"
		check "the $what image of this release exists in Docker ($id)" "docker image inspect $id; run the installer again (stage 72 builds it)" worker_image_exists "$id"
	else
		warn_check "this release has no $what image yet (stage 72 could not build it); neod builds it at the first $first"
	fi
	for file in "$NEO_OPT"/releases/*/app/"$folder"/IMAGE_ID; do
		[ -f "$file" ] || continue
		release="$(dirname "$(dirname "$(dirname "$file")")")"
		[ "$(readlink -f "$release")" != "$current" ] || continue
		id="$(tr -d '[:space:]' <"$file")"
		if worker_image_exists "$id"; then
			pass "the $what image of the kept release $(basename "$release") exists in Docker"
		else
			info "the $what image ($id) of the kept release $(basename "$release") is gone: a rollback to it has no $what until the installer runs again"
		fi
	done
}

icloud_image_verify() {
	worker_image_verify icloud "iCloud worker" "iCloud run"
}

takeout_image_verify() {
	# a release that does not ship the worker (older than the import) has no folder: nothing to say
	[ -d "$NEO_OPT/current/app/takeout" ] || return 0
	worker_image_verify takeout "Google Photos import worker" "import"
}

# The Node is part of the release: /opt/neo/node is the link current/node, the release's link points at a Node folder, and it runs.
node_follows_release() {
	[ "$(readlink "$NEO_OPT/node")" = current/node ] && [ -L "$NEO_OPT/current/node" ] && "$NEO_OPT/node/bin/node" --version >/dev/null
}

# Whether a unit starts at boot: it is enabled, or, with the state lock configured, wanted by neo-unlocked.target (stage 89 takes the
# units that need the encrypted volume out of multi-user.target on purpose).
unit_enabled() {
	if state_lock_configured; then
		[ -e "$NEO_SYSTEMD_DIR/neo-unlocked.target.wants/$1" ] || systemctl is-enabled --quiet "$1"
	else
		systemctl is-enabled --quiet "$1"
	fi
}
unit_active_and_enabled() {
	systemctl is-active --quiet "$1" && unit_enabled "$1"
}

# prop_is <property> <expected value> (the effective setting of neo.service, drop-ins included)
prop_is() {
	[ "$(systemctl show neo.service --property "$1" --value)" = "$2" ]
}

# systemd shows the group @system-service expanded into an allow-list of syscalls: it has the usual ones and not reboot.
syscall_filter_is_system_service() {
	local list
	list=" $(systemctl show neo.service --property SystemCallFilter --value) "
	[[ "$list" == *" epoll_wait "* && "$list" != *" reboot "* && "$list" != *" mount "* ]]
}

# The filter also leaves out @privileged (setuid, chown, ...; capset alone comes back, see the unit) and @resources
# (setrlimit, nice, ...).
syscall_filter_drops_privileged() {
	local list
	list=" $(systemctl show neo.service --property SystemCallFilter --value) "
	[[ "$list" != *" setuid "* && "$list" != *" chown "* && "$list" != *" setrlimit "* && "$list" != *" nice "* ]]
}

# systemd prints the families in its own order, so compare as a set.
address_families_are_unix_inet_netlink() {
	local families
	families="$(systemctl show neo.service --property RestrictAddressFamilies --value | tr ' ' '\n' | sort | tr '\n' ' ')"
	[ "$families" = "AF_INET AF_INET6 AF_NETLINK AF_UNIX " ]
}

# SystemCallErrorNumber shows as the number (1) or the name, depending on the systemd version.
syscall_error_is_eperm() {
	local value
	value="$(systemctl show neo.service --property SystemCallErrorNumber --value)"
	[ "$value" = 1 ] || [ "$value" = EPERM ]
}

# True when a user in `id -nG neo` is in none of the privileged groups. The group docker is allowed on a host where
# stage 72 made neo a Docker user (NEO_DOCKER=1 in neo.env; root-equivalent like libvirt, see spec 4.1).
no_privileged_groups() {
	local group allowed=" "
	[ "$(env_get "$NEO_ENV_FILE" NEO_DOCKER)" != 1 ] || allowed=" docker "
	for group in $(id -nG "$NEO_USER"); do
		case "$group" in docker) [[ "$allowed" == *" docker "* ]] || return 1 ;; sudo | wheel | root | adm | disk | shadow) return 1 ;; esac
	done
}

no_sudoers_entry() {
	! grep -rqE "^[[:space:]]*($NEO_USER|%$NEO_USER)[[:space:]]" /etc/sudoers /etc/sudoers.d 2>/dev/null
}

# True when the file has exactly one neo line and it is the restricted one: the exact options, an ed25519 key, the comment.
# $1 = the file in the login user's home, $2 = the login user. The file is read AS that user, in a new session, for at
# most 5 s and 1 MiB: root never opens a path the user controls, so a named pipe or a symlink to a device cannot hang the
# install or have side effects as root.
neo_key_line_ok() {
	local content lines rest pattern='^ssh-ed25519 [A-Za-z0-9+/]+=* neo-terminal$'
	content="$(setsid --wait runuser -u "$2" -- timeout 5 head -c 1048576 -- "$1" 2>/dev/null)" || return 1
	lines="$(awk -v comment="$NEO_KEY_COMMENT" '$NF == comment' <<<"$content")"
	case "$lines" in '' | *$'\n'*) return 1 ;; esac
	rest="${lines#"$NEO_KEY_OPTIONS "}"
	[ "$rest" != "$lines" ] && [[ "$rest" =~ $pattern ]]
}

# A line of /proc/<pid>/status, the value only.
proc_status() {
	awk -F':[ \t]*' -v key="$2" '$1 == key { print $2 }' "/proc/$1/status"
}

# ---- Docker (stage 72): the checks of the panel and of a worker ----
docker_version_ok() {
	local v
	v="$(docker version --format '{{.Server.Version}}' 2>/dev/null | head -n 1)"
	[ -n "$v" ] && version_ge "$v" "$NEO_DOCKER_MIN_VERSION"
}
compose_version_ok() {
	local v
	v="$(docker compose version --short 2>/dev/null | head -n 1)"
	v="${v#v}"
	[ -n "$v" ] && version_ge "$v" "$NEO_COMPOSE_MIN_VERSION"
}
neo_in_docker_group() {
	[[ " $(id -nG "$NEO_USER") " == *" docker "* ]]
}
neo_proxy_is_internal() {
	local want
	want="$(env_get "$NEO_ENV_FILE" NEO_DOCKER_PROXY_SUBNET)"
	[ "$(docker network inspect neo-proxy --format '{{.Internal}} {{range .IPAM.Config}}{{.Subnet}}{{end}}')" = "true $want" ]
}
docker_user_jump_is_first() {
	local ipt
	for ipt in iptables ip6tables; do
		command -v "$ipt" >/dev/null 2>&1 || continue
		# ip6tables has the chain only when Docker manages it.
		"$ipt" -S DOCKER-USER >/dev/null 2>&1 || { [ "$ipt" = ip6tables ] && continue; return 1; }
		[ "$("$ipt" -S DOCKER-USER | grep -- '^-A DOCKER-USER' | head -n 1)" = "-A DOCKER-USER -j NEO-DOCKER" ] || return 1
		[ "$("$ipt" -S DOCKER-USER | grep -c -- '-j NEO-DOCKER$')" = 1 ] || return 1
	done
}
neo_docker_chain_has_bridge_rule() {
	iptables -S NEO-DOCKER | grep -q -- '^-A NEO-DOCKER -i br0 -o br0 -j ACCEPT$'
}
neo_docker_chain_fences_bridges() {
	iptables -S NEO-DOCKER | grep -q -- '^-A NEO-DOCKER .*-i br-+ .*-j DROP$'
}
neo_can_run_docker() {
	setsid --wait runuser -u "$NEO_USER" -- env HOME="$NEO_STATE" DOCKER_CONFIG="$NEO_DOCKER_STATE" timeout 30 docker ps >/dev/null
}
# The engine, neo's group and network, the firewall and the stack folder.
docker_engine_verify() {
	check "docker is active" "docker.service is not running" systemctl is-active --quiet docker.service
	check "docker starts at boot" "docker.service is not enabled" unit_enabled docker.service
	check "docker is $NEO_DOCKER_MIN_VERSION or newer" "docker version --format '{{.Server.Version}}'" docker_version_ok
	check "docker compose is $NEO_COMPOSE_MIN_VERSION or newer" "docker compose version --short" compose_version_ok
	check "neo is in the group docker" "id -nG neo: $(id -nG "$NEO_USER")" neo_in_docker_group
	info "neo is in docker (root-equivalent, see spec 4.1)"
	check "the Docker network neo-proxy is internal and has the subnet of neo.env" "docker network inspect neo-proxy" neo_proxy_is_internal
	check "the first rule of DOCKER-USER is the jump to NEO-DOCKER, and only once" "iptables -S DOCKER-USER" docker_user_jump_is_first
	if [ -d /sys/class/net/br0 ]; then
		check "NEO-DOCKER accepts bridged VM traffic on br0" "iptables -S NEO-DOCKER has no br0 rule" neo_docker_chain_has_bridge_rule
	fi
	check "NEO-DOCKER keeps containers off the LAN by the Docker bridges (br-+), not by address range" "iptables -S NEO-DOCKER has no br-+ drop" neo_docker_chain_fences_bridges
	check "neo-docker-firewall.service is active" "systemctl status neo-docker-firewall.service" systemctl is-active --quiet neo-docker-firewall.service
	check "neo-docker-firewall.service starts at boot" "systemctl is-enabled neo-docker-firewall.service" unit_enabled neo-docker-firewall.service
	check "$NEO_STACKS_DIR is 2775 root:$NEO_STACKS_GROUP" "missing, or wrong mode or owner" mode_is "$NEO_STACKS_DIR" 2775 "root:$NEO_STACKS_GROUP"
}
# The limit on what Compose may open (docs/stack-files.md, "What Compose can open"). neod runs in a unit of its own, which can
# refuse what a shell is allowed: where the running server has said what it found, that is the answer; otherwise it is tried from
# this shell, and the line says so. Never a failure: where Compose cannot be limited, it runs without this protection.
NEO_WALL_REPORT_FILE=/run/neo/compose-wall.json

# As neo: with only /usr given, a file in /usr opens and one outside it does not.
compose_wall_try() {
	local usr=path-beneath:read-file,execute,read-dir:/usr
	setsid --wait runuser -u "$NEO_USER" -- timeout 10 setpriv --landlock-access fs --landlock-rule "$usr" -- cat /usr/lib/os-release >/dev/null 2>&1 &&
		! setsid --wait runuser -u "$NEO_USER" -- timeout 10 setpriv --landlock-access fs --landlock-rule "$usr" -- cat /etc/passwd >/dev/null 2>&1
}

compose_wall_verify() {
	local report why
	local without="Compose runs without its second protection" see='see "What Compose can open" in docs/stack-files.md'
	case "$(env_get "$NEO_ENV_FILE" NEO_COMPOSE_WALL)" in
	off | '"off"' | "'off'")
		warn_check "$without: it is switched off (NEO_COMPOSE_WALL=off in $NEO_ENV_FILE)"
		return 0
		;;
	esac
	# a box has no neo.service: its Compose runs in job units, which restrict nothing this shell does not
	if neo_is_worker; then
		if compose_wall_try; then
			pass "Compose can be limited to a stack's own folder (tried as neo from this shell, as a job unit of this box runs it)"
		else
			warn_check "$without: this server cannot limit it (tried as neo from this shell), $see"
		fi
		return 0
	fi
	report="$(cat "$NEO_WALL_REPORT_FILE" 2>/dev/null || true)"
	case "$report" in
	*'"on":true'*)
		pass "neod limits what Compose may open (its own answer)"
		;;
	*'"on":false'*)
		why="$(printf '%s' "$report" | sed -n 's/.*"why":"\([a-z-]*\)".*/\1/p')"
		warn_check "$without (neod's own answer: ${why:-no reason given}), $see"
		;;
	*)
		if ! compose_wall_try; then
			warn_check "$without: this server cannot limit it (tried as neo from this shell), $see"
		elif [[ " $(systemctl show neo.service --property SystemCallFilter --value) " != *" capset "* ]]; then
			warn_check "neo.service does not let neod limit what Compose may open (its SystemCallFilter has no capset): run install.sh again, $see"
		else
			pass "Compose can be limited to a stack's own folder (tried from this shell and neo.service allows it; neod itself has not said yet: neo docker wall-check)"
		fi
		;;
	esac
}

# neo's own folders, the LAN address and whether neo really reaches the daemon.
docker_state_verify() {
	check "$NEO_STACKS_STATE is 0700 neo:neo" "missing, or wrong mode or owner" mode_is "$NEO_STACKS_STATE" 700 "$NEO_USER:$NEO_USER"
	check "$NEO_DOCKER_STATE is 0700 neo:neo" "missing, or wrong mode or owner" mode_is "$NEO_DOCKER_STATE" 700 "$NEO_USER:$NEO_USER"
	local docker_lan_env docker_lan_now
	docker_lan_env="$(env_get "$NEO_ENV_FILE" NEO_LAN_IP)"
	docker_lan_now="$(primary_ip)"
	if [ -n "$docker_lan_env" ] && [ -n "$docker_lan_now" ] && [ "$docker_lan_env" != "$docker_lan_now" ]; then
		warn_check "NEO_LAN_IP in neo.env is $docker_lan_env but this host answers on $docker_lan_now now (DHCP?): run install.sh again so direct ports and LAN publishing follow it, and give the NIC a DHCP reservation"
	fi
	check "neo can run docker ps" "docker ps as neo failed" neo_can_run_docker
	compose_wall_verify
}
# The iCloud and Google Photos workers belong to the panel: stage 72 builds neither on a worker.
worker_images_verify() {
	if [ -z "$(docker image ls --quiet --filter 'reference=local/neo-*' 2>/dev/null)" ]; then
		pass "no worker images (iCloud, Google Photos) on this box"
	else
		warn_check "this box has a local/neo-* image, which neod does not build on a second box"
	fi
}

# ---- a worker (second box, stage 59) ----
# Everything the worker role has to be, in one function so that the checks of the panel below stay as they are. A worker has no
# neo.service and no panel, so the panel's checks (service, /healthz, hardening of the unit, Drop, gateway, ...) do not apply; what is
# checked is what box 1 depends on: the way in (sshd, the two root-owned key files, the forced command), the agent's hello, libvirt, the
# helper, jobs, the bridge, the update files, and that nothing of the panel is installed.

# True when the file has no key line but the ones matching the pattern: at most $3 lines, at least $4. $1 file, $2 extended regex.
worker_key_lines_ok() {
	local lines count
	lines="$(grep -Ev '^(#|$)' "$1" || true)"
	count=0
	if [ -n "$lines" ]; then count="$(printf '%s\n' "$lines" | wc -l)"; fi
	[ "$count" -le "$3" ] && [ "$count" -ge "$4" ] || return 1
	[ -z "$lines" ] || ! printf '%s\n' "$lines" | grep -Evq "$2"
}
worker_agent_key_re='^restrict,from="[0-9A-Fa-f.:,]+" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43} '"$NEO_AGENT_KEY_COMMENT"'$'
worker_terminal_key_re='^'"$NEO_BOX_TERMINAL_OPTIONS"',from="[0-9A-Fa-f.:,]+" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43} '"$NEO_BOX_TERMINAL_COMMENT"'$'
# What sshd applies to neo from box 1's address (the first one of agent.keys), as `sshd -T` prints it.
worker_sshd_for_neo() {
	local from
	from="$(neo_agent_keys_installed_from)"
	[ -n "$from" ] || return 1
	"$(command -v sshd || echo /usr/sbin/sshd)" -T -C "user=$NEO_USER,host=localhost,addr=${from%%,*}"
}
worker_sshd_applies() {
	local settings want
	settings="$(worker_sshd_for_neo)" || return 1
	for want in "authorizedkeysfile $NEO_AGENT_KEYS" "forcecommand $NEO_AGENT_BIN" 'permittty no' 'passwordauthentication no' 'kbdinteractiveauthentication no' \
		'allowtcpforwarding no' 'allowagentforwarding no' 'allowstreamlocalforwarding no' 'x11forwarding no' 'permittunnel no' 'pubkeyauthentication yes'; do
		grep -qxi "$want" <<<"$settings" || {
			printf 'sshd does not apply "%s" to %s\n' "$want" "$NEO_USER" >&2
			return 1
		}
	done
}
# A locked account (neo has no password) only logs in with a key when sshd runs PAM.
worker_sshd_uses_pam() {
	local settings
	# not `sshd -T | grep -q`: grep ends early, sshd gets SIGPIPE and pipefail fails the check
	settings="$(worker_sshd_for_neo)" || return 1
	grep -qxi 'usepam yes' <<<"$settings"
}
worker_sshd_terminal_key() {
	local login settings
	login="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)"
	[ -n "$login" ] || return 1
	settings="$("$(command -v sshd || echo /usr/sbin/sshd)" -T -C "user=$login,host=localhost,addr=127.0.0.1")" || return 1
	grep -i '^authorizedkeysfile ' <<<"$settings" | grep -qF "$NEO_TERMINAL_KEYS"
}
# neo cannot write what lets box 1 in: the files, the folder, the drop-in.
worker_neo_cannot_write() {
	local path
	for path in "$NEO_SSH_DIR" "$NEO_AGENT_KEYS" "$NEO_TERMINAL_KEYS" "$NEO_AGENT_SSHD_DROPIN" "$NEO_AGENT_BIN" "$NEO_OPT/bin"; do
		if setsid --wait runuser -u "$NEO_USER" -- test -w "$path"; then
			printf '%s is writable by %s\n' "$path" "$NEO_USER" >&2
			return 1
		fi
	done
}
neo_password_locked() {
	[ "$(passwd -S "$NEO_USER" | awk '{ print $2 }')" = L ]
}
# The agent's hello, with the command sshd forces for neo (not a guess at the path), started as neo, stdin closed.
worker_agent_hello() {
	local settings cmd out version
	settings="$(worker_sshd_for_neo)" || return 1
	cmd="$(awk '$1 == "forcecommand" { $1 = ""; sub(/^ /, ""); print }' <<<"$settings")"
	[ "$cmd" = "$NEO_AGENT_BIN" ] || return 1
	version="$(tr -d '\n' <"$NEO_OPT/current/VERSION")"
	out="$(setsid --wait runuser -u "$NEO_USER" -- timeout 20 /bin/sh -c "$cmd" </dev/null 2>/dev/null | head -n 1 || true)"
	[[ "$out" == '{'*'"v":1'* ]] && [[ "$out" == *'"role":"worker"'* ]] && [[ "$out" == *'"release":"'"$version"'"'* ]]
}
worker_libvirt_pool_ok() {
	local info
	info="$(setsid --wait runuser -u "$NEO_USER" -- virsh -c qemu:///system pool-info --pool "$1")" || return 1
	grep -Eq '^State:[[:space:]]+running' <<<"$info" && grep -Eq '^Autostart:[[:space:]]+yes' <<<"$info"
}
worker_neo_groups_have_libvirt() {
	local groups
	groups=" $(id -nG "$NEO_USER") "
	[[ "$groups" == *" libvirt "* && "$groups" == *" libvirt-qemu "* ]]
}
worker_helper_answers_neo() {
	local request='{"v":1,"id":"verify","op":"helper.ping","args":{}}' script
	script='const s=require("node:net").connect(process.argv[1]);let b="";s.on("data",d=>{b+=d;if(b.includes("\n")){console.log(b);process.exit(0)}});s.on("error",()=>process.exit(1));s.write(process.argv[2]+"\n");setTimeout(()=>process.exit(1),15000)'
	setsid --wait runuser -u "$NEO_USER" -- timeout 20 "$NEO_OPT/node/bin/node" -e "$script" "$NEO_HELPER_RUN/helper.sock" "$request" | grep -q '"ok":true'
}
# The units and files of the panel: none of them exists on a worker.
worker_panel_leftovers() {
	local pattern found=0 file
	for pattern in neo.service 'neo-caddy*' 'neo-dns-*' 'neo-drop-*' 'neo-signin-*' 'neo-cloudflared*' 'neo-flows-*' neo-power.service 'neo-unlock-*' neo-state-*; do
		for file in "$NEO_SYSTEMD_DIR"/$pattern; do
			[ -e "$file" ] || continue
			printf 'found %s\n' "$file" >&2
			found=1
		done
	done
	[ "$found" -eq 0 ]
}
verify_worker() {
	local version
	version="$(tr -d '\n' <"$NEO_OPT/current/VERSION")"
	info "role: worker (second box); the panel's checks do not apply"
	check "the role is recorded: NEO_ROLE=worker in neo.env" "$NEO_ENV_FILE has no NEO_ROLE=worker" test "$(env_get "$NEO_ENV_FILE" NEO_ROLE)" = worker
	check "release link points into /opt/neo/releases" "current is not a link to releases/<version>" test "$(readlink "$NEO_OPT/current")" = "releases/$version"
	check "node is the one of the current release" "$NEO_OPT/node must be a link to current/node, and current/node a link to a Node folder that runs" node_follows_release
	check "the release's agent is there" "$NEO_OPT/current/app/dist/agent/main.js is missing" test -f "$NEO_OPT/current/app/dist/agent/main.js"
	check "the packed copy of this release is in $NEO_PACKAGES_DIR (root's, readable)" "neo-$version-linux-*.tar.gz or its .sha256 is missing" \
		bash -c "set -e; f=\$(ls $NEO_PACKAGES_DIR/neo-$version-linux-*.tar.gz); [ -f \"\$f.sha256\" ]; [ \"\$(stat -c '%a %U:%G' \"\$f\")\" = '644 root:root' ]; cd $NEO_PACKAGES_DIR; sha256sum -c --status \"\$f.sha256\""

	check "/opt/neo is root-owned 0755" "wrong mode or owner" mode_is "$NEO_OPT" 755 root:root
	check "/var/lib/neo is 0750 neo:neo" "wrong mode or owner" mode_is "$NEO_STATE" 750 "$NEO_USER:$NEO_USER"
	check "/etc/neo is 0751 root:neo (the login user's terminal key is read from /etc/neo/ssh)" "wrong mode or owner" mode_is "$NEO_ETC" 751 "root:$NEO_USER"
	check "neo.env is 0640 root:neo" "wrong mode or owner" mode_is "$NEO_ENV_FILE" 640 "root:$NEO_USER"

	# The neo user: a locked password, /bin/sh only because sshd needs a shell for the forced command, nothing else.
	check "neo has the shell /bin/sh (a worker only: sshd needs a shell for the forced command)" "the shell of neo is not /bin/sh" test "$(getent passwd "$NEO_USER" | cut -d: -f7)" = /bin/sh
	check "neo's password is locked" "passwd -S neo does not say L" neo_password_locked
	check "neo is in no privileged group (sudo, docker, ...)" "neo is in: $(id -nG "$NEO_USER")" no_privileged_groups
	check "neo has no sudoers entry" "sudoers mentions neo" no_sudoers_entry

	# The way in for box 1.
	check "$NEO_SSH_DIR is 0755 root:root" "missing, or wrong mode or owner" mode_is "$NEO_SSH_DIR" 755 root:root
	check "agent.keys is 0644 root:root" "missing, or wrong mode or owner" mode_is "$NEO_AGENT_KEYS" 644 root:root
	check "agent.keys has exactly one line: restrict, from= box 1, one ed25519 key" "the file has another line, or none" worker_key_lines_ok "$NEO_AGENT_KEYS" "$worker_agent_key_re" 1 1
	check "terminal.keys is 0644 root:root" "missing, or wrong mode or owner" mode_is "$NEO_TERMINAL_KEYS" 644 root:root
	check "terminal.keys has no line, or one: restrict,pty,port-forwarding, from= box 1, one ed25519 key" "the file has another line" worker_key_lines_ok "$NEO_TERMINAL_KEYS" "$worker_terminal_key_re" 1 0
	check "the sshd drop-in is 0644 root:root" "$NEO_AGENT_SSHD_DROPIN is missing, or has the wrong mode or owner" mode_is "$NEO_AGENT_SSHD_DROPIN" 644 root:root
	check "the forced command $NEO_AGENT_BIN is 0755 root:root in a root folder" "missing, or wrong mode or owner" bash -c "[ \"\$(stat -c '%a %U:%G' $NEO_AGENT_BIN)\" = '755 root:root' ] && [ \"\$(stat -c '%a %U:%G' $NEO_OPT/bin)\" = '755 root:root' ]"
	check "neo cannot write the key files, the drop-in or the forced command" "see above" worker_neo_cannot_write
	check "sshd is active" "ssh.service is not running" systemctl is-active --quiet ssh.service
	check "sshd starts at boot" "ssh.service is not enabled" systemctl is-enabled --quiet ssh.service
	check "sshd applies the worker rules to neo from box 1's address (agent.keys only, forced command, no tty, no forwarding, no password)" "see above (sshd -T -C user=neo,host=localhost,addr=<box 1>)" worker_sshd_applies
	check "sshd runs PAM (a locked account logs in with a key only then)" "UsePAM is off" worker_sshd_uses_pam
	check "sshd reads terminal.keys for the login user" "the login user's AuthorizedKeysFile does not list $NEO_TERMINAL_KEYS" worker_sshd_terminal_key
	check "the agent answers with its hello (protocol 1, role worker, release $version), started as sshd starts it" "the forced command did not print the hello of release $version as its first line (run it as neo: $NEO_AGENT_BIN)" worker_agent_hello
	check "tmux is installed" "tmux is not on the PATH" command -v tmux
	check "tmux.conf is 0644 root:root" "$NEO_TMUX_CONF is missing, or has the wrong mode or owner" mode_is "$NEO_TMUX_CONF" 644 root:root

	# What the agent works with: libvirt, neo-helper, jobs, the bridge, the update files.
	check "libvirtd is active" "libvirtd.service is not running" systemctl is-active --quiet libvirtd.service
	check "libvirtd starts at boot" "libvirtd.service is not enabled" unit_enabled libvirtd.service
	check "neo is in the groups libvirt and libvirt-qemu" "id -nG neo: $(id -nG "$NEO_USER")" worker_neo_groups_have_libvirt
	check "pool $NEO_POOL_VMS is running with autostart, as neo" "virsh -c qemu:///system pool-info --pool $NEO_POOL_VMS as neo" worker_libvirt_pool_ok "$NEO_POOL_VMS"
	check "pool $NEO_POOL_ISO is running with autostart, as neo" "virsh -c qemu:///system pool-info --pool $NEO_POOL_ISO as neo" worker_libvirt_pool_ok "$NEO_POOL_ISO"
	libvirtd_watchdog_verify
	kept_firmware_verify
	smartctl_verify
	if [ -c /dev/kvm ]; then
		pass "KVM available"
	elif [ "$(env_get "$NEO_ENV_FILE" NEO_VM_ACCEL)" = tcg ]; then
		warn_check "no KVM: VMs run under TCG (test host only)"
	else
		fail "KVM" "/dev/kvm is missing and NEO_VM_ACCEL is not tcg"
	fi
	check "neo-helper.socket is active" "neo-helper.socket is not listening" systemctl is-active --quiet neo-helper.socket
	check "neo-helper.socket starts at boot" "neo-helper.socket is not enabled" unit_enabled neo-helper.socket
	check "the neo user gets an answer from neo-helper" "a helper.ping from the neo user failed (journalctl -u neo-helper)" worker_helper_answers_neo
	check "polkit rule is 0644 root:root" "$NEO_POLKIT_RULE is missing, or has the wrong mode or owner" mode_is "$NEO_POLKIT_RULE" 644 root:root
	check "jobs directory is 0700 neo:neo" "$NEO_JOBS_DIR is missing, or has the wrong mode or owner" mode_is "$NEO_JOBS_DIR" 700 "$NEO_USER:$NEO_USER"
	if [ "$(env_get "$NEO_ENV_FILE" NEO_BRIDGE)" = br0 ]; then
		check "br0 exists" "no bridge named br0" test -d /sys/class/net/br0/bridge
		check "br0 has an IPv4 address" "br0 has no IPv4 address" bash -c "[ -n \"\$(ip -4 -o addr show dev br0)\" ]"
	else
		info "no br0: VMs can use NAT only"
	fi
	check "/var/lib/neo-update is 0755 root:root" "wrong mode or owner (stage 78 makes it)" mode_is /var/lib/neo-update 755 root:root
	check "the update scripts in /usr/local/lib/neo/update are 0755 root:root" "a script is missing, or has the wrong mode or owner" \
		bash -c "for f in run.sh rollback.sh lib.sh; do [ \"\$(stat -c '%a %U:%G' /usr/local/lib/neo/update/\$f)\" = '755 root:root' ] || exit 1; done"
	# Docker (stage 72). NEO_DOCKER=0 is a box whose owner said --no-docker.
	if [ "$(env_get "$NEO_ENV_FILE" NEO_DOCKER)" = 1 ]; then
		docker_engine_verify
		docker_state_verify
		worker_images_verify
	else
		info "docker: not installed by neod (--no-docker), so no stacks"
	fi
	check "neo.service and the units of the panel (gateway, DNS, Drop, sign-in, cloudflared, flows) do not exist" "see above" worker_panel_leftovers
}

[ "$(id -u)" -eq 0 ] || {
	echo "run verify.sh as root" >&2
	exit 2
}

# A worker is checked by its own list and ends here.
if neo_is_worker; then
	verify_worker
	echo
	printf 'verify: %d passed, %d failed\n' "$PASSED" "$FAILED"
	[ "$FAILED" -eq 0 ]
	exit $?
fi

expected_version="$(tr -d '\n' <"$NEO_OPT/current/VERSION")"
check "service is active" "neo.service is not running" systemctl is-active --quiet neo.service
check "service starts at boot" "neo.service is not enabled" unit_enabled neo.service

health="$(curl -sS --max-time 5 -w ' %{http_code}' "$(local_url)/healthz" 2>/dev/null || true)"
case "$health" in
*'"version":"'"$expected_version"'"'*' 200') pass "/healthz is 200 and reports $expected_version" ;;
*) fail "/healthz" "expected 200 with version $expected_version, got: ${health:-no answer}" ;;
esac

check "release link points into /opt/neo/releases" "current is not a link to releases/<version>" \
	test "$(readlink "$NEO_OPT/current")" = "releases/$expected_version"
check "node is installed" "$NEO_OPT/node/bin/node is missing" test -x "$NEO_OPT/node/bin/node"
check "node is the one of the current release" "$NEO_OPT/node must be a link to current/node, and current/node a link to a Node folder that runs" node_follows_release

# Modes and owners.
check "/opt/neo is root-owned 0755" "wrong mode or owner" mode_is "$NEO_OPT" 755 root:root
check "/var/lib/neo is 0750 neo:neo" "wrong mode or owner" mode_is "$NEO_STATE" 750 "$NEO_USER:$NEO_USER"
check "catalog state is private" "stage 20 creates the catalog folder" mode_is "$NEO_STATE/catalog" 700 "$NEO_USER:$NEO_USER"
check "/etc/neo is 0750 root:neo" "wrong mode or owner" mode_is "$NEO_ETC" 750 "root:$NEO_USER"
check "neo.env is 0640 root:neo" "wrong mode or owner" mode_is "$NEO_ENV_FILE" 640 "root:$NEO_USER"
check "secret.key is 0600 neo:neo" "missing, or wrong mode or owner" mode_is "$NEO_STATE/secret.key" 600 "$NEO_USER:$NEO_USER"
check "secret.key.recovery is 0600 neo:neo" "missing, or wrong mode or owner" mode_is "$NEO_STATE/secret.key.recovery" 600 "$NEO_USER:$NEO_USER"
check "neo.db is 0600 neo:neo" "missing, or wrong mode or owner" mode_is "$(env_get "$NEO_ENV_FILE" NEO_DB)" 600 "$NEO_USER:$NEO_USER"
check "neo.service is 0644 root:root" "wrong mode or owner" mode_is "$NEO_UNIT" 644 root:root

# The neo user.
check "neo has no login shell" "the shell of neo is not nologin" test "$(getent passwd "$NEO_USER" | cut -d: -f7)" = /usr/sbin/nologin
check "neo is in no privileged group (sudo, docker, ...)" "neo is in: $(id -nG "$NEO_USER")" no_privileged_groups
check "neo has no sudoers entry" "sudoers mentions neo" no_sudoers_entry

# Hardening as systemd applies it (this includes drop-ins), then as the running process has it.
check "unit: User=neo" "systemd applies a different value (systemctl show neo.service)" prop_is User "$NEO_USER"
check "unit: NoNewPrivileges=yes" "systemd applies a different value (systemctl show neo.service)" prop_is NoNewPrivileges yes
check "unit: ProtectSystem=strict" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectSystem strict
check "unit: ProtectHome=yes" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectHome yes
check "unit: PrivateTmp=yes" "systemd applies a different value (systemctl show neo.service)" prop_is PrivateTmp yes
# With the state lock configured the drop-in 61-neo-unlock-dns.conf adds -/etc/neo/unlock-dns to ReadWritePaths (E3b bug 11)
if [ "$(env_get "$NEO_ENV_FILE" NEO_DOCKER)" = 1 ]; then
	check "unit: ReadWritePaths=/var/lib/neo -/var/lib/neo-gateway -/var/lib/neonotesnas -/var/lib/neomemorynas -/run/neo-drop /srv/stacks" "systemd applies a different value (systemctl show neo.service)" prop_is ReadWritePaths "$(neo_expected_rw_paths 1)"
else
	check "unit: ReadWritePaths=/var/lib/neo -/var/lib/neo-gateway -/var/lib/neonotesnas -/var/lib/neomemorynas -/run/neo-drop" "systemd applies a different value (systemctl show neo.service)" prop_is ReadWritePaths "$(neo_expected_rw_paths 0)"
fi
check "unit: UV_THREADPOOL_SIZE=16 (a hung NFS share cannot stall the thread pool)" "systemd applies a different Environment (systemctl show neo.service)" bash -c "systemctl show neo.service --property Environment --value | tr ' ' '\\n' | grep -qx UV_THREADPOOL_SIZE=16"
check "unit: no PrivateMounts or MountFlags (mounts the helper makes reach neod)" "systemd applies PrivateMounts=yes or MountFlags=private" bash -c "[ \"\$(systemctl show neo.service --property PrivateMounts --value)\" != yes ] && [ \"\$(systemctl show neo.service --property MountFlags --value)\" != private ]"
check "unit: ProtectKernelTunables=yes" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectKernelTunables yes
check "unit: ProtectKernelModules=yes" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectKernelModules yes
check "unit: ProtectControlGroups=yes" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectControlGroups yes
check "unit: RestrictSUIDSGID=yes" "systemd applies a different value (systemctl show neo.service)" prop_is RestrictSUIDSGID yes
check "unit: RestrictRealtime=yes" "systemd applies a different value (systemctl show neo.service)" prop_is RestrictRealtime yes
check "unit: LockPersonality=yes" "systemd applies a different value (systemctl show neo.service)" prop_is LockPersonality yes
check "unit: MemoryDenyWriteExecute=no (Node's JIT)" "systemd applies a different value (systemctl show neo.service)" prop_is MemoryDenyWriteExecute no
check "unit: CapabilityBoundingSet is empty" "systemd applies a different value (systemctl show neo.service)" prop_is CapabilityBoundingSet ""
check "unit: SystemCallFilter=@system-service" "systemd applies a different filter (systemctl show neo.service)" syscall_filter_is_system_service
check "unit: SystemCallFilter=~@privileged @resources" "systemd applies a different filter (systemctl show neo.service)" syscall_filter_drops_privileged
check "unit: SystemCallErrorNumber=EPERM" "systemd applies a different value (systemctl show neo.service)" syscall_error_is_eperm
check "unit: ProtectProc=invisible" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectProc invisible
check "unit: PrivateDevices=yes" "systemd applies a different value (systemctl show neo.service)" prop_is PrivateDevices yes
check "unit: ProtectKernelLogs=yes" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectKernelLogs yes
check "unit: ProtectClock=yes" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectClock yes
check "unit: RuntimeDirectory=neo (the service-auth socket's directory; /run/neo-drop is made by tmpfiles.d, not by the unit)" "systemd applies a different value (systemctl show neo.service)" prop_is RuntimeDirectory neo
check "unit: RuntimeDirectoryMode=0711 (only neo can create the service-auth socket)" "systemd applies a different value (systemctl show neo.service)" prop_is RuntimeDirectoryMode 0711
check "unit: ProtectHostname=yes" "systemd applies a different value (systemctl show neo.service)" prop_is ProtectHostname yes
check "unit: RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK" "systemd applies a different value (systemctl show neo.service)" address_families_are_unix_inet_netlink

pid="$(systemctl show neo.service --property MainPID --value)"
if [ "${pid:-0}" -gt 0 ] && [ -r "/proc/$pid/status" ]; then
	check "process: runs as neo" "uid is not neo" test "$(proc_status "$pid" Uid | awk '{ print $1 }')" = "$(id -u "$NEO_USER")"
	check "process: no_new_privs is set" "NoNewPrivs is not 1" test "$(proc_status "$pid" NoNewPrivs)" = 1
	check "process: capability bounding set is empty" "CapBnd is not zero" test "$(proc_status "$pid" CapBnd)" = 0000000000000000
	check "process: a seccomp filter is active" "Seccomp is not 2" test "$(proc_status "$pid" Seccomp)" = 2
else
	fail "process checks" "neo.service has no main process"
fi

# The terminal host: tmux, sshd, neo's restricted key in the login user's authorized_keys, neo's tmux config.
check "tmux is installed" "tmux is not on the PATH" command -v tmux
check "sshd is active" "ssh.service is not running" systemctl is-active --quiet ssh.service
check "sshd starts at boot" "ssh.service is not enabled" systemctl is-enabled --quiet ssh.service
check "tmux.conf is 0644 root:root" "$NEO_TMUX_CONF is missing, or has the wrong mode or owner" mode_is "$NEO_TMUX_CONF" 644 root:root
login_user="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)"
if [ -n "$login_user" ] && getent passwd "$login_user" >/dev/null; then
	pass "neo.env: NEO_LOGIN_USER=$login_user is an existing user"
	login_home="$(getent passwd "$login_user" | cut -d: -f6)"
	login_group="$(id -gn "$login_user")"
	check ".ssh of $login_user is 0700 $login_user" "missing, or wrong mode or owner" mode_is "$login_home/.ssh" 700 "$login_user:$login_group"
	check "authorized_keys of $login_user is 0600 $login_user" "missing, or wrong mode or owner" mode_is "$login_home/.ssh/authorized_keys" 600 "$login_user:$login_group"
	check "authorized_keys has one neod key, restricted to $NEO_KEY_OPTIONS" "no neod line, more than one, or other options" neo_key_line_ok "$login_home/.ssh/authorized_keys" "$login_user"
else
	fail "neo.env: NEO_LOGIN_USER" "not set, or not an existing user: ${login_user:-unset}"
fi

# The terminal feature (an owner may switch it off in neo.env; then there is nothing to check). node-pty is loaded as the neo
# user with the bundled Node, from @neo/host, which owns it (pnpm does not hoist it into app/node_modules).
node_pty_loads() {
	(cd "$NEO_OPT/current/app" && setsid --wait runuser -u "$NEO_USER" -- timeout 20 "$NEO_OPT/node/bin/node" -e \
		'require("node:module").createRequire(require("node:fs").realpathSync("node_modules/@neo/host") + "/package.json")("@lydell/node-pty")')
}
case ",$(env_get "$NEO_ENV_FILE" NEO_FEATURES)," in
*,terminal,*)
	pass "neo.env: the terminal feature is on"
	check "terminal: node-pty loads under the bundled Node as $NEO_USER" "@lydell/node-pty did not load (is the release complete for this architecture?)" node_pty_loads
	;;
esac

# The machine features the owner switched on in neo.env (all of them by default on a fresh install).
case ",$(env_get "$NEO_ENV_FILE" NEO_FEATURES)," in
*,machines,*)
	pass "neo.env: the machines feature is on"
	info "neo.env features: $(env_get "$NEO_ENV_FILE" NEO_FEATURES)"
	;;
*)
	info "neo.env: the machines feature is off, so the Machines tab is hidden (the libvirt checks below still apply)"
	;;
esac

# The desktop feature: the shell keeps the owner's choices (Open at start, accent, Dock, apps) on the server through it. The
# installer adds it to every host, so a host without it was edited by hand since.
desktop_features="$(env_get "$NEO_ENV_FILE" NEO_FEATURES)"
# A hand-written value may be quoted or have blanks; systemd and neo read NEO_FEATURES="home, desktop" as home,desktop.
desktop_features="${desktop_features//[\"\' ]/}"
case ",$desktop_features," in
*,desktop,*)
	pass "neo.env: the desktop feature is on (the shell's server-side settings)"
	;;
*)
	warn_check "neo.env: the desktop feature is off, so the shell cannot keep its settings (run the installer again, or add ,desktop to NEO_FEATURES and run systemctl restart neo)"
	;;
esac

# The Docker features the owner switched on in neo.env (all of them by default on a fresh install; --no-docker, --no-nas,
# --no-cloudflared and --skip-gateway leave out the parts that need what they skip).
case ",$(env_get "$NEO_ENV_FILE" NEO_FEATURES)," in
*,docker,*)
	pass "neo.env: the docker features are on"
	docker_parts=""
	for docker_part in docker.git docker.tunnel docker.nas docker.backups; do
		case ",$(env_get "$NEO_ENV_FILE" NEO_FEATURES)," in
		*",$docker_part,"*) docker_parts="$docker_parts $docker_part" ;;
		esac
	done
	info "neo.env docker parts:${docker_parts:- none}"
	;;
*)
	info "neo.env: the docker feature is off, so the Docker pages are hidden (the Docker checks below still apply when Docker is installed)"
	;;
esac

# Virtual machines: libvirt, the neo user's groups, the pools, the NVRAM templates, KVM.
check "libvirtd is active" "libvirtd.service is not running" systemctl is-active --quiet libvirtd.service
check "libvirtd starts at boot" "libvirtd.service is not enabled" unit_enabled libvirtd.service
neo_groups_have_libvirt() {
	local groups
	groups=" $(id -nG "$NEO_USER") "
	[[ "$groups" == *" libvirt "* && "$groups" == *" libvirt-qemu "* ]]
}
check "neo is in the groups libvirt and libvirt-qemu" "id -nG neo: $(id -nG "$NEO_USER")" neo_groups_have_libvirt
info "neo is in libvirt (root-equivalent, see spec 4.1)"
pool_ok() {
	local info
	info="$(setsid --wait runuser -u "$NEO_USER" -- virsh -c qemu:///system pool-info --pool "$1")" || return 1
	grep -Eq '^State:[[:space:]]+running' <<<"$info" && grep -Eq '^Autostart:[[:space:]]+yes' <<<"$info"
}
check "pool $NEO_POOL_VMS is running with autostart, as neo" "virsh -c qemu:///system pool-info --pool $NEO_POOL_VMS as neo" pool_ok "$NEO_POOL_VMS"
check "pool $NEO_POOL_ISO is running with autostart, as neo" "virsh -c qemu:///system pool-info --pool $NEO_POOL_ISO as neo" pool_ok "$NEO_POOL_ISO"
libvirtd_watchdog_verify
is_qcow2() {
	grep -Eq '"format": *"qcow2"' <(qemu-img info --output=json "$1")
}
case "$(uname -m)" in
x86_64) nvram_templates=(/usr/share/OVMF/OVMF_VARS_4M.qcow2 /usr/share/OVMF/OVMF_VARS_4M.ms.qcow2) ;;
aarch64) nvram_templates=(/usr/share/AAVMF/AAVMF_VARS.qcow2) ;;
*) nvram_templates=() ;;
esac
for template in "${nvram_templates[@]}"; do
	check "NVRAM template $template is qcow2" "missing or not qcow2" is_qcow2 "$template"
done
if [ -c /dev/kvm ]; then
	pass "KVM available"
elif [ "$(env_get "$NEO_ENV_FILE" NEO_VM_ACCEL)" = tcg ]; then
	warn_check "no KVM: VMs run under TCG (test host only)"
else
	fail "KVM" "/dev/kvm is missing and NEO_VM_ACCEL is not tcg"
fi

# Tailscale (stage 62): only when it is installed (--no-tailscale hosts have none).
if command -v tailscale >/dev/null 2>&1; then
	check "tailscaled is active" "tailscaled.service is not running" systemctl is-active --quiet tailscaled.service
	check "tailscaled starts at boot" "tailscaled.service is not enabled" systemctl is-enabled --quiet tailscaled.service
	nonlocal_bind_is_on() {
		[ "$(sysctl -n net.ipv4.ip_nonlocal_bind)" = 1 ] && [ "$(grep -c 'ip_nonlocal_bind = 1' /etc/sysctl.d/60-neo.conf 2>/dev/null || true)" -ge 2 ]
	}
	check "ip_nonlocal_bind is on (now and at boot)" "net.ipv4.ip_nonlocal_bind is not 1, or /etc/sysctl.d/60-neo.conf is missing" nonlocal_bind_is_on
	tailscale_backend="$(tailscale status --json 2>/dev/null | sed -n 's/^[[:space:]]*"BackendState":[[:space:]]*"\([A-Za-z]*\)".*/\1/p' | head -n 1 || true)"
	if [ "$tailscale_backend" != Running ]; then
		warn_check "Tailscale is not logged in (sudo tailscale up)"
	fi
else
	info "tailscale is not installed (install.sh --no-tailscale, or not yet)"
fi

# neo-helper (stage 67): the socket is listening with the right owner and mode, and the neo user can ask it.
check "neo-helper.socket is active" "neo-helper.socket is not listening" systemctl is-active --quiet neo-helper.socket
check "neo-helper.socket starts at boot" "neo-helper.socket is not enabled" unit_enabled neo-helper.socket
check "the rename script of neo-helper is 0755 root:root" "/usr/local/lib/neo/host/set-name.sh is missing or has the wrong mode or owner: run install.sh again (stage 67)" \
	mode_is /usr/local/lib/neo/host/set-name.sh 755 root:root
check "the helper socket is 0660 root:neo in a 0750 root:neo directory" "$NEO_HELPER_RUN/helper.sock or $NEO_HELPER_RUN has the wrong mode or owner" \
	bash -c "[ \"\$(stat -c '%a %U:%G' $NEO_HELPER_RUN/helper.sock)\" = '660 root:$NEO_USER' ] && [ \"\$(stat -c '%a %U:%G' $NEO_HELPER_RUN)\" = '750 root:$NEO_USER' ]"
helper_answers_neo() {
	local request='{"v":1,"id":"verify","op":"helper.ping","args":{}}' script
	script='const s=require("node:net").connect(process.argv[1]);let b="";s.on("data",d=>{b+=d;if(b.includes("\n")){console.log(b);process.exit(0)}});s.on("error",()=>process.exit(1));s.write(process.argv[2]+"\n");setTimeout(()=>process.exit(1),15000)'
	setsid --wait runuser -u "$NEO_USER" -- timeout 20 "$NEO_OPT/node/bin/node" -e "$script" "$NEO_HELPER_RUN/helper.sock" "$request" | grep -q '"ok":true'
}
check "the neo user gets an answer from neo-helper" "a helper.ping from the neo user failed (journalctl -u neo-helper)" helper_answers_neo

# Memory's search index (stage 81). The socket listens on every host, as neod's alone; the process behind it is asked only with
# the feature on, so that a check starts nothing otherwise. All of it warns only: neod runs without, and an update is not undone
# for a search.
memory_warn() {
	local name="$1" fact="$2"
	shift 2
	if "$@" >/dev/null 2>&1; then pass "$name"; else warn_check "$name: $fact"; fi
}
memory_socket_is_neos() {
	[ "$(stat -c '%a %U:%G' "$NEO_MEMORY_RUN/index.sock")" = "600 $NEO_USER:$NEO_USER" ]
}
memory_folders_are_neos() {
	[ "$(stat -c '%a %U:%G' "$NEO_STATE/memory-index")" = "700 $NEO_USER:$NEO_USER" ] &&
		[ "$(stat -c '%a %U:%G' "$NEO_STATE/memory-model")" = "700 $NEO_USER:$NEO_USER" ]
}
# One request over the socket, as neod asks it (`progress` reads and loads no model): 4 bytes of length, then JSON.
memory_index_answers_neo() {
	local script
	script='const s=require("node:net").connect(process.argv[1]);const q=Buffer.from(JSON.stringify({id:1,request:{op:"progress",to:"live"}}));const h=Buffer.alloc(4);h.writeUInt32BE(q.length);let b=Buffer.alloc(0);s.on("connect",()=>s.write(Buffer.concat([h,q])));s.on("data",d=>{b=Buffer.concat([b,d]);if(b.length>=4&&b.length>=4+b.readUInt32BE(0))process.exit(JSON.parse(b.subarray(4).toString()).reply.ok===true?0:1)});s.on("error",()=>process.exit(1));s.on("close",()=>process.exit(1));setTimeout(()=>process.exit(1),15000)'
	setsid --wait runuser -u "$NEO_USER" -- timeout 20 "$NEO_OPT/node/bin/node" -e "$script" "$NEO_MEMORY_RUN/index.sock"
}
memory_warn "neo-memory.socket is active" "Memory's search does not work (systemctl status neo-memory.socket)" systemctl is-active --quiet neo-memory.socket
memory_warn "neo-memory.socket starts at boot" "it is not enabled: run install.sh again" unit_enabled neo-memory.socket
memory_warn "the search index socket is 0600 $NEO_USER:$NEO_USER" "$NEO_MEMORY_RUN/index.sock is missing or has the wrong mode or owner" memory_socket_is_neos
memory_warn "Memory's index and model folders are $NEO_USER's alone" "$NEO_STATE/memory-index or memory-model is missing or not 0700: run install.sh again" memory_folders_are_neos
if neo_feature_on memory; then
	memory_warn "the neo user gets an answer from the search index" "no answer (journalctl -u neo-memory)" memory_index_answers_neo
fi

# The power button (stage 61): logind must ignore the key (the drop-in), and neo-power.service, which reads the button, starts at boot.
# A host without a power button (a VM) leaves the service stopped on purpose: it logs "no power button" and exits 0.
power_dropin_is_neos() {
	[ -f "$NEO_POWER_LOGIND_DROPIN" ] &&
		grep -qx '\[Login\]' "$NEO_POWER_LOGIND_DROPIN" &&
		grep -qx 'HandlePowerKey=ignore' "$NEO_POWER_LOGIND_DROPIN" &&
		grep -qx 'HandlePowerKeyLongPress=ignore' "$NEO_POWER_LOGIND_DROPIN"
}
# A VM keeps its power key for the hypervisor (`virsh shutdown`, libvirt-guests): stage 61 installs neither the service nor the drop-in
# there, and a leftover of either would turn the hypervisor's ACPI shutdown into a "single press" that does nothing.
power_absent_on_vm() {
	[ ! -e "$NEO_SYSTEMD_DIR/neo-power.service" ] && [ ! -e "$NEO_POWER_LOGIND_DROPIN" ]
}
# neo-power runs `neo device list` once at start (apps/server/src/power/main.ts; approve.ts formats the line) and logs "self-check: ..."
# when it works and "self-check FAILED" when it cannot run under the unit's sandbox. Only the current start counts (its invocation ID),
# so a unit that was fixed and restarted passes. The check takes about a second and the unit may have been started a moment before
# verify (install stage 90 restarts neo, and neo-power with it): while the unit is running and has logged neither line, wait for one
# (the CLI's own timeout is 30 s). Prints ok, failed, or pending (no line after the wait: no evidence, so verify warns).
# A unit that is not running (no power button, a crash that the warning above reports) or never started has nothing more to log: ok.
power_selfcheck_result() {
	local invocation out waited=0 limit="${NEO_VERIFY_SELFCHECK_WAIT:-35}"
	[[ "$limit" =~ ^[0-9]+$ ]] || limit=35
	invocation="$(systemctl show neo-power.service --property=InvocationID --value 2>/dev/null || true)"
	if [ -z "$invocation" ]; then
		echo ok
		return 0
	fi
	while :; do
		out="$(journalctl -u neo-power.service --no-pager "_SYSTEMD_INVOCATION_ID=$invocation" 2>/dev/null || true)"
		if [[ "$out" == *'self-check FAILED'* ]]; then
			echo failed
			return 0
		fi
		if [[ "$out" == *'self-check: '* ]]; then
			echo ok
			return 0
		fi
		if ! systemctl is-active --quiet neo-power.service; then
			echo ok
			return 0
		fi
		if [ "$waited" -ge "$limit" ]; then
			echo pending
			return 0
		fi
		sleep 1
		waited=$((waited + 1))
	done
}
if host_is_vm; then
	check "a VM leaves the power key to the hypervisor (no neo-power.service, no logind drop-in)" "neo-power.service or $NEO_POWER_LOGIND_DROPIN exists on a VM: run the installer again (stage 61 removes them)" power_absent_on_vm
	info "neo-power: this host is a VM (new devices are approved with sudo neo device approve <code>, with the code the waiting page shows)"
else
	check "logind ignores the power key (neo-power.conf)" "$NEO_POWER_LOGIND_DROPIN is missing or lacks HandlePowerKey=ignore or HandlePowerKeyLongPress=ignore" power_dropin_is_neos
	check "neo-power.service starts at boot" "neo-power.service is not enabled" unit_enabled neo-power.service
	if ! systemctl is-active --quiet neo-power.service; then
		if journalctl -u neo-power.service --no-pager -n 20 2>/dev/null | grep -q 'no power button'; then
			info "neo-power: this host has no power button (new devices are approved with sudo neo device approve <code>, with the code the waiting page shows)"
		else
			warn_check "neo-power.service is not running (journalctl -u neo-power)"
		fi
	fi
	selfcheck="$(power_selfcheck_result)"
	if [ "$selfcheck" = pending ]; then
		warn_check "neo-power's start-up self-check has not reported yet (waited ${NEO_VERIFY_SELFCHECK_WAIT:-35} s; journalctl -u neo-power)"
	else
		check "neo-power's start-up self-check passed (neo device list runs under the unit)" "journalctl -u neo-power reports 'self-check FAILED' for this start: a single press will not approve anything (run journalctl -u neo-power)" test "$selfcheck" = ok
	fi
fi

# The apt update units (stage 69): the eight fixed units, the configuration files and the script the package-list unit runs as
# root are root's, the log directory is not writable by neo, and the host bundles of auto-update are in a root-only folder.
apt_units_are_roots() {
	local unit
	for unit in neo-apt-check neo-apt-upgrade neo-apt-simulate neo-apt-security-on neo-apt-security-off neo-apt-upgrade-list neo-apt-needrestart neo-apt-restart-services; do
		[ "$(stat -c '%a %U:%G' "$NEO_SYSTEMD_DIR/$unit.service")" = '644 root:root' ] || return 1
	done
	[ "$(stat -c '%a %U:%G' /var/lib/neo-apt)" = '755 root:root' ] &&
		[ "$(stat -c '%a %U:%G' /var/lib/neo-apt/auto-update)" = '700 root:root' ] &&
		[ "$(stat -c '%a %U:%G' /usr/share/neo/apt/neo-apt-upgrade-list.sh)" = '755 root:root' ] &&
		[ "$(stat -c '%a %U:%G' /usr/share/neo/apt/neo-apt-security-kernel.sh)" = '755 root:root' ] &&
		[ "$(stat -c '%a %U:%G' /usr/share/neo/apt/52neo-security-updates)" = '644 root:root' ] &&
		[ "$(stat -c '%a %U:%G' /usr/share/neo/apt/52neo-security-updates.off)" = '644 root:root' ]
}
check "the apt update units, their config and /var/lib/neo-apt are root-owned" "a neo-apt-* unit, /usr/share/neo/apt, /var/lib/neo-apt or /var/lib/neo-apt/auto-update (0700) is missing or has the wrong mode or owner" apt_units_are_roots
# needrestart is optional, neo's configuration for it is not: stage 69 installs it whether or not the package is there, so a
# needrestart that is installed later never restarts neo's own units or containers.
check "needrestart is told not to restart neod's own services" "/etc/needrestart/conf.d/neo.conf is missing or has the wrong mode or owner (stage 69 installs it)" mode_is /etc/needrestart/conf.d/neo.conf 644 root:root
# The hardware check (stage 78): the fixed unit and script are root's, and neo cannot write the folder of its request and reports.
hwcheck_is_roots() {
	[ "$(stat -c '%a %U:%G' "$NEO_SYSTEMD_DIR/neo-hwcheck.service")" = '644 root:root' ] &&
		[ "$(stat -c '%a %U:%G' "$NEO_SYSTEMD_DIR/neo-hwcheck-boot.service")" = '644 root:root' ] &&
		systemctl is-enabled --quiet neo-hwcheck-boot.service &&
		[ "$(stat -c '%a %U:%G' /var/lib/neo-hwcheck)" = '755 root:root' ] &&
		[ "$(stat -c '%a %U:%G' /usr/share/neo/hwcheck/run.sh)" = '755 root:root' ] &&
		[ ! -e /etc/neo/hwcheck-test.env ]
}
check "the hardware check unit, its script and /var/lib/neo-hwcheck are root-owned, and no test configuration is left" "neo-hwcheck.service, neo-hwcheck-boot.service (enabled), /usr/share/neo/hwcheck/run.sh or /var/lib/neo-hwcheck is missing or has the wrong mode or owner (stage 78), or /etc/neo/hwcheck-test.env exists" hwcheck_is_roots
# neo's self-update (stage 78): root's folder and the three fixed scripts of the unit the helper starts.
check "/var/lib/neo-update is 0755 root:root" "wrong mode or owner (stage 78 makes it)" mode_is /var/lib/neo-update 755 root:root
for update_script in run.sh rollback.sh lib.sh; do
	check "update script $update_script is 0755 root:root" "missing, or wrong mode or owner (stage 78 installs it)" mode_is "/usr/local/lib/neo/update/$update_script" 755 root:root
done
check "the helper can write /var/lib/neo-update (ReadWritePaths of neo-helper.service)" "neo-helper.service does not list /var/lib/neo-update" \
	bash -c "systemctl show neo-helper.service --property ReadWritePaths --value | tr ' ' '\\n' | grep -qx -- '-/var/lib/neo-update'"
# The release keys of the signed update: the two folders are root's 0755, every key in them is a root-owned 0644 file (the helper
# refuses a key that anybody else could write), and the host has at least one key at the top (any channel).
update_keys_are_roots() {
	local dir file count=0
	for dir in /usr/local/lib/neo/update/keys /usr/local/lib/neo/update/keys/nightly; do
		[ ! -L "$dir" ] && [ "$(stat -c '%a %U:%G' "$dir")" = '755 root:root' ] || return 1
	done
	for file in /usr/local/lib/neo/update/keys/*.pub /usr/local/lib/neo/update/keys/nightly/*.pub; do
		[ -e "$file" ] || continue
		[ ! -L "$file" ] && [ -f "$file" ] && [ "$(stat -c '%a %U:%G' "$file")" = '644 root:root' ] || return 1
		count=$((count + 1))
	done
	[ "$count" -ge 1 ]
}
check "the update keys are root's: folders 0755, key files 0644, at least one key" "/usr/local/lib/neo/update/keys (or nightly/) or a .pub file in it is missing or has the wrong mode or owner (stage 78 makes them)" update_keys_are_roots
check "/var/lib/neo-update/kept is 0755 root:root" "missing, a link, or the wrong mode or owner (stage 78 makes it)" mode_is /var/lib/neo-update/kept 755 root:root
check "neo-update-recover.service starts at boot" "neo-update-recover.service is not enabled (stage 78 enables it)" unit_enabled neo-update-recover.service

# The file browser's services (stage 73): both sockets listen with the right owner and mode, the host service runs as the
# login user, and the neo user gets an answer from each (`home` for the host, a `stat` of /mnt/neo for the roots: a missing
# folder on a host without NAS support is still an answer, a refusal as INVALID is not).
for files_unit in neo-files-host neo-files-roots; do
	check "$files_unit.socket is active and starts at boot" "$files_unit.socket is not listening or not enabled (journalctl -u $files_unit.socket)" \
		unit_active_and_enabled "$files_unit.socket"
done
check "the file sockets are 0660 root:$NEO_USER in a 0750 root:$NEO_USER directory" "$NEO_FILES_RUN or a socket in it has the wrong mode or owner" \
	bash -c "[ \"\$(stat -c '%a %U:%G' $NEO_FILES_RUN/host.sock)\" = '660 root:$NEO_USER' ] && [ \"\$(stat -c '%a %U:%G' $NEO_FILES_RUN/roots.sock)\" = '660 root:$NEO_USER' ] && [ \"\$(stat -c '%a %U:%G' $NEO_FILES_RUN)\" = '750 root:$NEO_USER' ]"
files_answers_neo() {
	local socket="$1" request="$2" script
	script='const s=require("node:net").connect(process.argv[1]);let b="";s.on("data",d=>{b+=d;if(b.includes("\n"))process.exit(b.startsWith("NEOFILES1 ")&&!b.includes("\"code\":\"INVALID\"")?0:1)});s.on("error",()=>process.exit(1));s.write(process.argv[2]+"\n");setTimeout(()=>process.exit(1),15000)'
	setsid --wait runuser -u "$NEO_USER" -- timeout 20 "$NEO_OPT/node/bin/node" -e "$script" "$socket" "$request"
}
files_login_user_now="$(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)"
check "the host file service answers the neo user" "a file call over $NEO_FILES_RUN/host.sock failed (journalctl -u 'neo-files-host@*')" \
	files_answers_neo "$NEO_FILES_RUN/host.sock" '{"op":"home"}'
check "the host file service runs as the login user ($files_login_user_now)" "neo-files-host@.service has another User= than NEO_LOGIN_USER" \
	bash -c "[ \"\$(systemctl show -p User --value neo-files-host@verify.service)\" = '$files_login_user_now' ]"
check "the roots file service answers the neo user" "a file call over $NEO_FILES_RUN/roots.sock failed (journalctl -u 'neo-files-roots@*')" \
	files_answers_neo "$NEO_FILES_RUN/roots.sock" '{"op":"stat","path":"/mnt/neo"}'
home_folders_verify "$files_login_user_now"

# neo Drop (stage 74): the confined file process and the public service run, the public one is sandboxed as a throwaway user with
# no IP address at all (it listens on the unix socket neo-drop-public.socket makes for Caddy), the socket neo makes for it is 0660
# group neo-drop, and the Drop folders are neo's alone.
unit_is_up() {
	local unit="$1" _
	# unit_enabled, not `systemctl is-enabled`: with the state lock configured the Drop units are wanted by neo-unlocked.target, not by
	# multi-user.target (units.list), and is-enabled calls them disabled (found while merging main into feat/state-encryption)
	unit_enabled "$unit" || return 1
	# They start without waiting (stage 90): the file process may still be waiting for neo's links.
	for _ in $(seq 1 30); do
		systemctl is-active --quiet "$unit" && return 0
		sleep 1
	done
	return 1
}
unit_prop_is() {
	[ "$(systemctl show "$1" --property "$2" --value)" = "$3" ]
}
drop_ip_filter_is_deny_all() {
	local deny allow
	deny="$(systemctl show neo-drop-public.service --property IPAddressDeny --value)"
	allow="$(systemctl show neo-drop-public.service --property IPAddressAllow --value)"
	[[ "$deny" == *"0.0.0.0/0"* && "$deny" == *"::/0"* && -z "$allow" ]]
}
drop_public_has_no_test_switch() {
	# NEO_DROP_ORIGIN_HTTP=1 lets room pages on plain http open sockets, NEO_DROP_PUBLIC_PORT makes the service listen on a TCP port,
	# NEO_DROP_PUBLIC_CHUNK_BYTES shrinks the upload chunks (all tests only): nothing may set them on the real service
	local env
	env="$(systemctl show neo-drop-public.service --property Environment --value)"
	[[ "$env" != *NEO_DROP_ORIGIN_HTTP* && "$env" != *NEO_DROP_PUBLIC_PORT* && "$env" != *NEO_DROP_PUBLIC_CHUNK_BYTES* ]]
}
drop_public_run_is_neo_drop_only() {
	local pid
	pid="$(systemctl show neo-drop-public.service --property MainPID --value)"
	[ -n "$pid" ] && [ "$pid" != 0 ] || return 1
	# /run inside the unit: neo's folder (only api.sock in it is for the group) and the one empty folder systemd leaves; no D-Bus, no
	# journald socket, no libvirt, no Docker, no service-auth socket, no Caddy
	[ "$(find "/proc/$pid/root/run" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort | paste -sd ' ' -)" = "neo-drop systemd" ]
}
for drop_unit in neo-drop-files neo-drop-public; do
	check "$drop_unit.service is enabled and running" "not enabled or not active (journalctl -u $drop_unit.service)" unit_is_up "$drop_unit.service"
done
check "neo-drop-public: DynamicUser=yes" "systemd applies a different value (systemctl show neo-drop-public.service)" unit_prop_is neo-drop-public.service DynamicUser yes
check "neo-drop-public: ProtectSystem=strict" "systemd applies a different value (systemctl show neo-drop-public.service)" unit_prop_is neo-drop-public.service ProtectSystem strict
check "neo-drop-public: CapabilityBoundingSet is empty" "systemd applies a different value (systemctl show neo-drop-public.service)" unit_prop_is neo-drop-public.service CapabilityBoundingSet ""
check "neo-drop-public: NoNewPrivileges=yes" "systemd applies a different value (systemctl show neo-drop-public.service)" unit_prop_is neo-drop-public.service NoNewPrivileges yes
check "neo-drop-public: the only group is $NEO_DROP_GROUP" "SupplementaryGroups differs (systemctl show neo-drop-public.service)" unit_prop_is neo-drop-public.service SupplementaryGroups "$NEO_DROP_GROUP"
check "neo-drop-public: IPAddressDeny=any and no IPAddressAllow (no IP address at all, loopback included)" "systemd applies a different filter (systemctl show neo-drop-public.service)" drop_ip_filter_is_deny_all
check "neo-drop-public: RestrictAddressFamilies=AF_UNIX" "systemd applies a different value (systemctl show neo-drop-public.service)" unit_prop_is neo-drop-public.service RestrictAddressFamilies AF_UNIX
check "neo-drop-public: PrivateNetwork=yes (not the host's loopback, not its abstract sockets)" "systemd applies a different value (systemctl show neo-drop-public.service)" unit_prop_is neo-drop-public.service PrivateNetwork yes
check "neo-drop-public: none of the test switches (NEO_DROP_ORIGIN_HTTP, NEO_DROP_PUBLIC_PORT, NEO_DROP_PUBLIC_CHUNK_BYTES) is set" "a drop-in sets a test switch (systemctl show neo-drop-public.service --property Environment)" drop_public_has_no_test_switch
check "neo-drop-public: /run inside the unit holds only neo-drop and systemd (no D-Bus, journald, libvirt, Docker or service-auth socket)" "the unit sees more of /run (TemporaryFileSystem=/run:ro did not apply)" drop_public_run_is_neo_drop_only
check "neo-drop-public.socket is enabled and listening" "not enabled or not active (systemctl status neo-drop-public.socket)" unit_is_up neo-drop-public.socket
check "the socket Caddy dials, $NEO_DROP_PUBLIC_SOCKET, is 0600 $NEO_CADDY_USER:$NEO_CADDY_USER" "missing, or wrong mode or owner (neo-drop-public.socket makes it)" mode_is "$NEO_DROP_PUBLIC_SOCKET" 600 "$NEO_CADDY_USER:$NEO_CADDY_USER"
# The public sign-in (stage 74, 74-signin.sh): the same throwaway user with no IP address. Its service runs only once a
# connection came, so what systemd would apply to it is read, and the socket is what must be up.
signin_ip_filter_is_deny_all() {
	local deny allow
	deny="$(systemctl show neo-signin-public.service --property IPAddressDeny --value)"
	allow="$(systemctl show neo-signin-public.service --property IPAddressAllow --value)"
	[[ "$deny" == *"0.0.0.0/0"* && "$deny" == *"::/0"* && -z "$allow" ]]
}
signin_has_no_test_switch() {
	# NEO_SIGNIN_PUBLIC_PORT makes the service listen on a TCP port (tests only)
	[[ "$(systemctl show neo-signin-public.service --property Environment --value)" != *NEO_SIGNIN_PUBLIC_PORT* ]]
}
check "neo-signin-public.socket is enabled and listening" "not enabled or not active (systemctl status neo-signin-public.socket)" unit_is_up neo-signin-public.socket
check "the socket Caddy dials, $NEO_SIGNIN_PUBLIC_SOCKET, is 0600 $NEO_CADDY_USER:$NEO_CADDY_USER" "missing, or wrong mode or owner (neo-signin-public.socket makes it)" mode_is "$NEO_SIGNIN_PUBLIC_SOCKET" 600 "$NEO_CADDY_USER:$NEO_CADDY_USER"
check "neo-signin-public: DynamicUser=yes" "systemd applies a different value (systemctl show neo-signin-public.service)" unit_prop_is neo-signin-public.service DynamicUser yes
check "neo-signin-public: ProtectSystem=strict" "systemd applies a different value (systemctl show neo-signin-public.service)" unit_prop_is neo-signin-public.service ProtectSystem strict
check "neo-signin-public: CapabilityBoundingSet is empty" "systemd applies a different value (systemctl show neo-signin-public.service)" unit_prop_is neo-signin-public.service CapabilityBoundingSet ""
check "neo-signin-public: NoNewPrivileges=yes" "systemd applies a different value (systemctl show neo-signin-public.service)" unit_prop_is neo-signin-public.service NoNewPrivileges yes
check "neo-signin-public: the only group is $NEO_SIGNIN_GROUP" "SupplementaryGroups differs (systemctl show neo-signin-public.service)" unit_prop_is neo-signin-public.service SupplementaryGroups "$NEO_SIGNIN_GROUP"
check "neo-signin-public: IPAddressDeny=any and no IPAddressAllow" "systemd applies a different filter (systemctl show neo-signin-public.service)" signin_ip_filter_is_deny_all
check "neo-signin-public: RestrictAddressFamilies=AF_UNIX" "systemd applies a different value (systemctl show neo-signin-public.service)" unit_prop_is neo-signin-public.service RestrictAddressFamilies AF_UNIX
check "neo-signin-public: PrivateNetwork=yes" "systemd applies a different value (systemctl show neo-signin-public.service)" unit_prop_is neo-signin-public.service PrivateNetwork yes
check "neo-signin-public: the test switch NEO_SIGNIN_PUBLIC_PORT is not set" "a drop-in sets it (systemctl show neo-signin-public.service --property Environment)" signin_has_no_test_switch
check "neo-drop-files: no capabilities" "systemd applies a different value (systemctl show neo-drop-files.service)" unit_prop_is neo-drop-files.service CapabilityBoundingSet ""
# The file process runs as uid neo, like neo itself: without these it could reach neo through /proc/<pid>/root, a signal, shared
# memory or a key, and neo's own files with it. A PID namespace of its own (PrivatePIDs) leaves it only itself in /proc.
for drop_files_prop in "PrivateNetwork yes" "PrivatePIDs yes" "PrivateIPC yes" "ProcSubset pid" "ProtectProc invisible" "KeyringMode private" "NoNewPrivileges yes"; do
	# shellcheck disable=SC2086  # property and value, by design
	check "neo-drop-files: ${drop_files_prop% *}=${drop_files_prop#* }" "systemd applies a different value (systemctl show neo-drop-files.service)" unit_prop_is neo-drop-files.service $drop_files_prop
done
# The MainPID of neo-drop-files.service once its own mount namespace stands. For about a second after a start systemd reports a short-lived process
# that sets the namespaces up (it still has the host's mount namespace, or is gone again): reading /run of it shows the host's /run, or nothing, and a
# check run right after an install or an update failed on it (E3c: the installer's own verify, twice, with the unit healthy at rest).
drop_files_main_pid() {
	local pid _
	for _ in $(seq 1 30); do
		pid="$(systemctl show neo-drop-files.service --property MainPID --value)"
		if [ -n "$pid" ] && [ "$pid" != 0 ] && [ -d "/proc/$pid/root/run" ] &&
			[ "$(readlink "/proc/$pid/ns/mnt")" != "$(readlink /proc/1/ns/mnt)" ]; then
			printf '%s' "$pid"
			return 0
		fi
		sleep 0.5
	done
	return 1
}
drop_files_sees_only_itself() {
	local pid count
	pid="$(drop_files_main_pid)" || return 1
	[ -n "$pid" ] && [ "$pid" != 0 ] || return 1
	# root reads the /proc of the unit's own PID namespace through the process's root
	count="$(find "/proc/$pid/root/proc" -mindepth 1 -maxdepth 1 -name '[0-9]*' | wc -l)"
	[ "$count" = 1 ]
}
check "neo-drop-files: sees only its own process in /proc" "other processes are visible inside the unit (PrivatePIDs=yes did not apply)" drop_files_sees_only_itself
drop_files_has_no_run_or_state() {
	local pid
	pid="$(drop_files_main_pid)" || return 1
	[ -n "$pid" ] && [ "$pid" != 0 ] || return 1
	# systemd itself leaves one folder (systemd/incoming, root's, mode 0600) in the empty /run
	# `ls -A a b` prints the folder names ("a:") when it is given two folders, so each folder is listed alone (the one check that always failed in QEMU, E3c)
	[ "$(ls -A "/proc/$pid/root/run")" = systemd ] && [ -z "$(ls -A "/proc/$pid/root/var/lib" 2>/dev/null)" ] && [ -z "$(ls -A "/proc/$pid/root/var/log" 2>/dev/null)" ]
}
check "neo-drop-files: /run holds nothing of neod's, /var/lib and /var/log are empty inside the unit (no socket of neod, Docker or the helper)" "the unit sees files in /run, /var/lib or /var/log (TemporaryFileSystem= did not apply)" drop_files_has_no_run_or_state
drop_files_dev_shm_is_empty() {
	local pid
	pid="$(drop_files_main_pid)" || return 1
	[ -n "$pid" ] && [ "$pid" != 0 ] || return 1
	[ -z "$(ls -A "/proc/$pid/root/dev/shm" 2>/dev/null)" ]
}
check "neo-drop-files: /dev/shm is its own empty folder (nothing of the host's)" "the unit sees the host's /dev/shm (TemporaryFileSystem=/dev/shm:ro did not apply)" drop_files_dev_shm_is_empty
drop_files_filter_drops_keyring() {
	local list
	list=" $(systemctl show neo-drop-files.service --property SystemCallFilter --value) "
	[[ "$list" == *" epoll_wait "* && "$list" != *" keyctl "* && "$list" != *" process_vm_readv "* ]]
}
check "neo-drop-files: the syscall filter has no keyctl and no process_vm_readv" "systemd applies a different filter (systemctl show neo-drop-files.service)" drop_files_filter_drops_keyring
check "$NEO_DROP_TMPFILES makes $NEO_DROP_RUN" "missing or changed (stages 50 and 74 install it)" cmp -s "$HERE/tmpfiles/neo-drop.conf" "$NEO_DROP_TMPFILES"
check "neo.service can write $NEO_DROP_RUN (ReadWritePaths)" "systemd applies a different value (systemctl show neo.service)" \
	bash -c "systemctl show neo.service --property ReadWritePaths --value | tr ' ' '\n' | grep -qx -- '-$NEO_DROP_RUN'"
check "$NEO_DROP_RUN is 2710 $NEO_USER:$NEO_DROP_GROUP" "missing, or wrong mode or owner (tmpfiles.d makes it: $NEO_DROP_TMPFILES)" mode_is "$NEO_DROP_RUN" 2710 "$NEO_USER:$NEO_DROP_GROUP"
check "the Drop socket $NEO_DROP_RUN/api.sock is 0660 $NEO_USER:$NEO_DROP_GROUP" "missing, or wrong mode or owner (neod makes it when it starts)" mode_is "$NEO_DROP_RUN/api.sock" 660 "$NEO_USER:$NEO_DROP_GROUP"
# The file process's socket is neo's alone: a folder of mode 0700 and a socket with no bit for group or others.
check "the file process's folder $NEO_DROP_RUN/files is 0700 $NEO_USER (not the group's)" "wrong mode or owner (neod makes it)" \
	bash -c "[ \"\$(stat -c '%a %U' $NEO_DROP_RUN/files)\" = '2700 $NEO_USER' ] || [ \"\$(stat -c '%a %U' $NEO_DROP_RUN/files)\" = '700 $NEO_USER' ]"
check "the file process's socket $NEO_DROP_RUN/files/files.sock has no bit for group or others" "missing, or open to the group (UMask=0077 of neo-drop-files.service)" \
	bash -c "[[ \"\$(stat -c '%a' $NEO_DROP_RUN/files/files.sock)\" =~ ^[0-7]00\$ ]] && [ \"\$(stat -c '%U' $NEO_DROP_RUN/files/files.sock)\" = '$NEO_USER' ]"
check "$NEO_DROP_DIR is 0700 neo:neo" "missing, or wrong mode or owner (stage 74 makes it)" mode_is "$NEO_DROP_DIR" 700 "$NEO_USER:$NEO_USER"
check "$NEO_DROP_STAGING is 0700 neo:neo" "missing, or wrong mode or owner (stage 74 makes it)" mode_is "$NEO_DROP_STAGING" 700 "$NEO_USER:$NEO_USER"
for drop_mount in $NEO_DROP_MOUNTS; do
	check "$drop_mount is an empty 0755 root:root mount point" "missing, not empty, or wrong mode or owner (stage 74 makes it)" \
		bash -c "[ \"\$(stat -c '%a %U:%G' $drop_mount)\" = '755 root:root' ] && [ -z \"\$(ls -A $drop_mount)\" ]"
done

# How well sandboxed the root helper is (systemd-analyze security). Its capability set grows with the mount and firmware
# operations, so a level above 4.0 is a finding to read, not a failure: WARN. The units of the gateway are looked at the same way.
unit_exposure() {
	systemd-analyze security "$1" 2>/dev/null | sed -n 's/.*Overall exposure level for [^:]*: \([0-9][0-9.]*\).*/\1/p' | head -n 1
}
exposure_line() {
	local unit="$1" score
	[ -e "$NEO_SYSTEMD_DIR/$unit" ] || return 0
	score="$(unit_exposure "$unit" || true)"
	if [ -z "$score" ]; then
		info "systemd-analyze security gave no score for $unit"
	elif awk -v s="$score" 'BEGIN { exit !(s <= 4.0) }'; then
		pass "$unit exposure level $score (4.0 or lower)"
	else
		warn_check "$unit exposure level $score is above 4.0 (systemd-analyze security $unit)"
	fi
}
if command -v systemd-analyze >/dev/null 2>&1; then
	exposure_line neo-helper.service
	exposure_line neo-caddy.service
fi

# The gateway (stage 75): Caddy as neo-caddy on a unix admin socket, the directories neo writes configuration into, and the
# polkit rule for the gateway's units. Left out on a host installed with --skip-gateway (no unit file).
neo_in_caddy_group() {
	[[ " $(id -nG "$NEO_USER") " == *" $NEO_CADDY_USER "* ]]
}
caddy_prop_is() {
	[ "$(systemctl show neo-caddy.service --property "$1" --value)" = "$2" ]
}
caddy_admin_answers_neo() {
	setsid --wait runuser -u "$NEO_USER" -- timeout 10 curl -fsS --max-time 8 --unix-socket "$NEO_CADDY_RUN/admin.sock" http://localhost/config/ >/dev/null
}
if [ -e "$NEO_SYSTEMD_DIR/neo-caddy.service" ]; then
	check "neo-caddy.service is active" "neo-caddy.service is not running (journalctl -u neo-caddy)" systemctl is-active --quiet neo-caddy.service
	check "neo-caddy.service starts at boot" "neo-caddy.service is not enabled" unit_enabled neo-caddy.service
	check "caddy is root-owned 0755 in /opt/neo/caddy" "$NEO_CADDY_BIN is missing, or has the wrong mode or owner" mode_is "$NEO_CADDY_BIN" 755 root:root
	check "unit: neo-caddy runs as $NEO_CADDY_USER" "systemd applies a different value (systemctl show neo-caddy.service)" caddy_prop_is User "$NEO_CADDY_USER"
	check "unit: neo-caddy has only CAP_NET_BIND_SERVICE" "systemd applies a different value (systemctl show neo-caddy.service)" caddy_prop_is CapabilityBoundingSet cap_net_bind_service
	check "unit: neo-caddy NoNewPrivileges=yes" "systemd applies a different value (systemctl show neo-caddy.service)" caddy_prop_is NoNewPrivileges yes
	check "unit: neo-caddy ProtectSystem=strict" "systemd applies a different value (systemctl show neo-caddy.service)" caddy_prop_is ProtectSystem strict
	check "neo is in the group $NEO_CADDY_USER (the admin socket)" "id -nG neo: $(id -nG "$NEO_USER")" neo_in_caddy_group
	check "$NEO_CADDY_RUN is 0750 $NEO_CADDY_USER:$NEO_CADDY_USER" "wrong mode or owner" mode_is "$NEO_CADDY_RUN" 750 "$NEO_CADDY_USER:$NEO_CADDY_USER"
	check "the Caddy admin socket is 0660 $NEO_CADDY_USER:$NEO_CADDY_USER" "$NEO_CADDY_RUN/admin.sock is missing, or has the wrong mode or owner" mode_is "$NEO_CADDY_RUN/admin.sock" 660 "$NEO_CADDY_USER:$NEO_CADDY_USER"
	check "the neo user can read Caddy's configuration over the admin socket" "GET /config/ over $NEO_CADDY_RUN/admin.sock as neo failed" caddy_admin_answers_neo
	check "$NEO_CADDY_STATE is 0700 $NEO_CADDY_USER:$NEO_CADDY_USER" "wrong mode or owner" mode_is "$NEO_CADDY_STATE" 700 "$NEO_CADDY_USER:$NEO_CADDY_USER"
	check "$NEO_GATEWAY_STATE/caddy is 2750 neo:$NEO_CADDY_USER" "wrong mode or owner" mode_is "$NEO_GATEWAY_STATE/caddy" 2750 "$NEO_USER:$NEO_CADDY_USER"
	check "$NEO_GATEWAY_STATE/vscode is 2750 neo:$NEO_CADDY_USER" "wrong mode or owner" mode_is "$NEO_GATEWAY_STATE/vscode" 2750 "$NEO_USER:$NEO_CADDY_USER"
	check "$NEO_GATEWAY_STATE/dns is 2750 neo:$NEO_DNS_USER" "wrong mode or owner" mode_is "$NEO_GATEWAY_STATE/dns" 2750 "$NEO_USER:$NEO_DNS_USER"
	check "the gateway polkit rule has the content of this release" "$NEO_GATEWAY_POLKIT_RULE differs from install/polkit/51-neo-gateway.rules" \
		cmp -s "$HERE/polkit/51-neo-gateway.rules" "$NEO_GATEWAY_POLKIT_RULE"
	# The private DNS (stage 76): the units are installed and enabled; they run only while neo has written their configuration.
	for dns_unit in neo-dns-ts neo-dns-lan; do
		check "$dns_unit.service has the content of this release" "$NEO_SYSTEMD_DIR/$dns_unit.service differs from install/units/$dns_unit.service" \
			cmp -s "$HERE/units/$dns_unit.service" "$NEO_SYSTEMD_DIR/$dns_unit.service"
		check "$dns_unit.service is enabled" "$dns_unit.service is not enabled" unit_enabled "$dns_unit.service"
	done
	check "dnsmasq is installed" "/usr/sbin/dnsmasq is missing (apt-get install dnsmasq-base)" test -x /usr/sbin/dnsmasq
else
	info "no gateway (install.sh --skip-gateway, or not yet)"
fi

# Trivy (stage 71): the pinned binary is root's, its cache and the scan scratch folder are neo's. A host whose download failed has
# no binary yet (a warning, not a failure: the Maintenance app says "Scanner not installed").
trivy_version_is_pinned() {
	[ "$("$NEO_TRIVY_BIN" --version | awk '$1 == "Version:" { print $2; exit }')" = "$(awk '$1 == "#" && $2 == "version" { print $3 }' "$HERE/trivy.sha256")" ]
}
if [ -e "$NEO_TRIVY_BIN" ]; then
	check "Trivy is root:root 0755" "wrong mode or owner" mode_is "$NEO_TRIVY_BIN" 755 root:root
	check "Trivy is the pinned version" "$NEO_TRIVY_BIN --version differs from install/trivy.sha256" trivy_version_is_pinned
	check "$NEO_TRIVY_CACHE is 0750 $NEO_USER:$NEO_USER" "wrong mode or owner" mode_is "$NEO_TRIVY_CACHE" 750 "$NEO_USER:$NEO_USER"
	check "$NEO_TMP is 0700 $NEO_USER:$NEO_USER" "wrong mode or owner" mode_is "$NEO_TMP" 700 "$NEO_USER:$NEO_USER"
else
	warn_check "Trivy is not installed ($NEO_TRIVY_BIN): run the installer again with a network"
fi

# cloudflared (stage 77): the unit is enabled and has the content of this release, the token (if any) is 0600 in neo's own
# directory, the log directory is for the service's group. It runs only once neo has written a token. Left out on a host
# installed with --no-cloudflared or --skip-gateway (no unit file).
cloudflared_prop_is() {
	[ "$(systemctl show neo-cloudflared.service --property "$1" --value)" = "$2" ]
}
neo_in_cloudflared_group() {
	[[ " $(id -nG "$NEO_USER") " == *" $NEO_CLOUDFLARED_USER "* ]]
}
if [ -e "$NEO_CLOUDFLARED_UNIT" ]; then
	check "neo-cloudflared.service has the content of this release" "$NEO_CLOUDFLARED_UNIT differs from install/units/neo-cloudflared.service" \
		cmp -s "$HERE/units/neo-cloudflared.service" "$NEO_CLOUDFLARED_UNIT"
	check "neo-cloudflared.service is enabled" "neo-cloudflared.service is not enabled" unit_enabled neo-cloudflared.service
	check "cloudflared is installed" "/usr/bin/cloudflared is missing" test -x /usr/bin/cloudflared
	check "unit: neo-cloudflared runs as $NEO_CLOUDFLARED_USER" "systemd applies a different value (systemctl show neo-cloudflared.service)" cloudflared_prop_is User "$NEO_CLOUDFLARED_USER"
	check "unit: neo-cloudflared has no capability" "systemd applies a different value (systemctl show neo-cloudflared.service)" cloudflared_prop_is CapabilityBoundingSet ""
	check "unit: neo-cloudflared NoNewPrivileges=yes" "systemd applies a different value (systemctl show neo-cloudflared.service)" cloudflared_prop_is NoNewPrivileges yes
	check "unit: neo-cloudflared ProtectSystem=strict" "systemd applies a different value (systemctl show neo-cloudflared.service)" cloudflared_prop_is ProtectSystem strict
	check "neo is in the group $NEO_CLOUDFLARED_USER (the log)" "id -nG neo: $(id -nG "$NEO_USER")" neo_in_cloudflared_group
	check "$NEO_CLOUDFLARED_LOG_DIR is 0750 $NEO_CLOUDFLARED_USER:$NEO_CLOUDFLARED_USER" "wrong mode or owner" mode_is "$NEO_CLOUDFLARED_LOG_DIR" 750 "$NEO_CLOUDFLARED_USER:$NEO_CLOUDFLARED_USER"
	check "$NEO_CLOUDFLARED_DIR is 0700 $NEO_USER:$NEO_USER" "wrong mode or owner" mode_is "$NEO_CLOUDFLARED_DIR" 700 "$NEO_USER:$NEO_USER"
	if [ -e "$NEO_CLOUDFLARED_TOKEN" ]; then
		check "the tunnel token file is 0600 $NEO_USER:$NEO_USER" "wrong mode or owner" mode_is "$NEO_CLOUDFLARED_TOKEN" 600 "$NEO_USER:$NEO_USER"
	fi
	check "the cloudflared command line holds no token" "the unit's ExecStart names the token itself" \
		bash -c "! systemctl show neo-cloudflared.service --property ExecStart --value | grep -q -- '--token '"
else
	info "no cloudflared (install.sh --no-cloudflared or --skip-gateway, or not yet)"
fi

# The Network tab (stage 79): the packages, the modules, each kernel setting, the units (content, capability, the fixed command
# lines), the owner marks, and that neo can reach the sockets. Left out on a host installed with --no-netflows (no unit file).
flows_unit_prop_is() {
	[ "$(systemctl show "$1" --property "$2" --value)" = "$3" ]
}
flows_sysctl_is() {
	[ "$(cat "$NEO_PROC_SYS/${1//.//}" 2>/dev/null)" = "$2" ]
}
flows_module_is_there() {
	# loaded, built in, or its settings directory is there
	grep -q "^$1 " /proc/modules 2>/dev/null || [ -d "$NEO_PROC_SYS/net/${2:-$1}" ]
}
flows_pcap_filter_is_fixed() {
	local want
	want="$(sed -n "s/^ExecStart=.* -s 2048 '\(.*\)'\$/\1/p" "$HERE/units/neo-flows-pcap@.service")"
	[ -n "$want" ] && systemctl show neo-flows-pcap@verify.service --property ExecStart --value | grep -qF -- "$want"
}
flows_marks_jump_once() {
	[ "$(iptables -t mangle -S OUTPUT | grep -c -- '-j NEO-FLOWS-MARK$')" = 1 ]
}
flows_marks_chain_has_neo() {
	# iptables-nft (Debian 13) lists an owner rule by the numeric uid, iptables-legacy by the name: either is neo's rule.
	local uid rules tail="-j CONNMARK --set-xmark 0x14/0xffff"
	uid="$(id -u "$NEO_USER")" || return 1
	rules="$(iptables -t mangle -S NEO-FLOWS-MARK)" || return 1
	grep -qF -- "--uid-owner $NEO_USER $tail" <<<"$rules" || grep -qF -- "--uid-owner $uid $tail" <<<"$rules"
}
flows_marks_never_decide() {
	! iptables -t mangle -S NEO-FLOWS-MARK | grep -qE -- '-j (ACCEPT|DROP|REJECT)'
}
flows_neo_can_write() {
	setsid --wait runuser -u "$NEO_USER" -- test -w "$NEO_FLOWS_RUN/$1.sock"
}
if [ -e "$NEO_SYSTEMD_DIR/neo-flows-ct.socket" ]; then
	check "netflows: conntrack is installed" "/usr/sbin/conntrack is missing (apt-get install conntrack)" test -x /usr/sbin/conntrack
	check "netflows: tcpdump is installed" "/usr/bin/tcpdump is missing (apt-get install tcpdump)" test -x /usr/bin/tcpdump
	check "netflows: the account $NEO_FLOWS_USER exists" "getent passwd $NEO_FLOWS_USER" getent passwd "$NEO_FLOWS_USER"
	check "netflows: br_netfilter is loaded at boot ($NEO_FLOWS_MODULES)" "$NEO_FLOWS_MODULES does not name br_netfilter and nf_conntrack" \
		bash -c "grep -qx br_netfilter '$NEO_FLOWS_MODULES' && grep -qx nf_conntrack '$NEO_FLOWS_MODULES'"
	check "netflows: br_netfilter is there now" "the module br_netfilter is not loaded (bridged VM traffic is not tracked)" flows_module_is_there br_netfilter bridge
	check "netflows: bridge-nf-call-iptables is 1" "/proc/sys/net/bridge/bridge-nf-call-iptables" flows_sysctl_is net.bridge.bridge-nf-call-iptables 1
	check "netflows: bridge-nf-call-ip6tables is 1" "/proc/sys/net/bridge/bridge-nf-call-ip6tables" flows_sysctl_is net.bridge.bridge-nf-call-ip6tables 1
	check "netflows: nf_conntrack_acct is 1 (byte counts)" "/proc/sys/net/netfilter/nf_conntrack_acct" flows_sysctl_is net.netfilter.nf_conntrack_acct 1
	check "netflows: nf_conntrack_timestamp is 1" "/proc/sys/net/netfilter/nf_conntrack_timestamp" flows_sysctl_is net.netfilter.nf_conntrack_timestamp 1
	check "netflows: $NEO_FLOWS_SYSCTL keeps the settings for the next boot" "$NEO_FLOWS_SYSCTL is missing or changed" \
		bash -c "grep -qx 'net.bridge.bridge-nf-call-iptables = 1' '$NEO_FLOWS_SYSCTL' && grep -qx 'net.netfilter.nf_conntrack_acct = 1' '$NEO_FLOWS_SYSCTL'"
	for flows_unit in $NEO_FLOWS_UNITS; do
		check "netflows: $flows_unit has the content of this release" "$NEO_SYSTEMD_DIR/$flows_unit differs from install/units/$flows_unit" \
			cmp -s "$HERE/units/$flows_unit" "$NEO_SYSTEMD_DIR/$flows_unit"
	done
	for flows_kind in ct ctdump pcap; do
		check "netflows: neo-flows-$flows_kind.socket is enabled and listening" "systemctl status neo-flows-$flows_kind.socket" \
			unit_active_and_enabled "neo-flows-$flows_kind.socket"
		check "netflows: neo-flows-$flows_kind.sock is 0600 $NEO_USER:$NEO_USER and neo can write it" "wrong mode or owner, or not writable by neo" \
			bash -c "[ \"\$(stat -c '%a %U:%G' '$NEO_FLOWS_RUN/$flows_kind.sock')\" = '600 $NEO_USER:$NEO_USER' ]"
		check "netflows: neo can reach neo-flows-$flows_kind.sock" "$NEO_USER cannot write $NEO_FLOWS_RUN/$flows_kind.sock" flows_neo_can_write "$flows_kind"
		check "netflows: neo-flows-$flows_kind@ runs as $NEO_FLOWS_USER" "systemctl show neo-flows-$flows_kind@verify.service" flows_unit_prop_is "neo-flows-$flows_kind@verify.service" User "$NEO_FLOWS_USER"
	done
	check "netflows: the conntrack units have only CAP_NET_ADMIN" "systemctl show neo-flows-ct@verify.service neo-flows-ctdump@verify.service" \
		bash -c "[ \"\$(systemctl show neo-flows-ct@verify.service --property CapabilityBoundingSet --value)\" = cap_net_admin ] && [ \"\$(systemctl show neo-flows-ctdump@verify.service --property CapabilityBoundingSet --value)\" = cap_net_admin ] && [ \"\$(systemctl show neo-flows-ct@verify.service --property AmbientCapabilities --value)\" = cap_net_admin ]"
	check "netflows: the capture unit has only CAP_NET_RAW" "systemctl show neo-flows-pcap@verify.service" \
		bash -c "[ \"\$(systemctl show neo-flows-pcap@verify.service --property CapabilityBoundingSet --value)\" = cap_net_raw ] && [ \"\$(systemctl show neo-flows-pcap@verify.service --property AmbientCapabilities --value)\" = cap_net_raw ]"
	check "netflows: the capture filter is the fixed one of this release" "the effective ExecStart of neo-flows-pcap@ differs from install/units/neo-flows-pcap@.service (a drop-in?)" flows_pcap_filter_is_fixed
	check "netflows: the units are sandboxed (NoNewPrivileges, ProtectSystem=strict, no addresses)" "systemctl show neo-flows-pcap@verify.service" \
		bash -c "[ \"\$(systemctl show neo-flows-pcap@verify.service --property NoNewPrivileges --value)\" = yes ] && [ \"\$(systemctl show neo-flows-pcap@verify.service --property ProtectSystem --value)\" = strict ]"
	check "netflows: $NEO_FLOWS_LIB/neo-flows-marks.sh has the content of this release" "differs from install/net/neo-flows-marks.sh" \
		cmp -s "$HERE/net/neo-flows-marks.sh" "$NEO_FLOWS_LIB/neo-flows-marks.sh"
	check "netflows: neo-flows-marks.service is enabled and active" "systemctl status neo-flows-marks.service" \
		unit_active_and_enabled neo-flows-marks.service
	check "netflows: mangle OUTPUT jumps to NEO-FLOWS-MARK once" "iptables -t mangle -S OUTPUT" flows_marks_jump_once
	check "netflows: NEO-FLOWS-MARK marks neod's own connections" "iptables -t mangle -S NEO-FLOWS-MARK" flows_marks_chain_has_neo
	check "netflows: NEO-FLOWS-MARK only sets marks (no ACCEPT, DROP or REJECT)" "iptables -t mangle -S NEO-FLOWS-MARK" flows_marks_never_decide
else
	info "no network flows (install.sh --no-netflows, or not yet)"
fi

# NAS support (stage 68): only when nfs-common is installed (--no-nas hosts have none). Shares are added later in the UI.
if command -v mount.nfs >/dev/null 2>&1; then
	NEO_NAS_ROOT=/mnt/neo
	check "/mnt/neo is 0755 root:root" "$NEO_NAS_ROOT is missing, or has the wrong mode or owner" mode_is "$NEO_NAS_ROOT" 755 root:root
	nas_units_are_neos() {
		local unit
		for unit in "$NEO_SYSTEMD_DIR"/mnt-neo-*.mount "$NEO_SYSTEMD_DIR"/mnt-neo-*.automount; do
			[ -e "$unit" ] || continue
			[ "$(head -n 1 "$unit")" = "# written by neo-helper" ] || return 1
			[ "$(stat -c '%a %U:%G' "$unit")" = "644 root:root" ] || return 1
		done
	}
	check "NFS mount units are neod's, 0644 root:root" "a mnt-neo-* unit lacks the neo-helper marker or has the wrong mode or owner" nas_units_are_neos
	# The Notes app writes to a share only through one bind mount of <share>/neo-notes onto $NEO_NOTES_MOUNT, made by the root
	# helper (var-lib-neonotesnas.mount). The mount point is root's and outside neo's tree. neo.service itself has no write access
	# to /mnt/neo. The unit checks run only when a share is chosen; the mount point checks always.
	notes_bind_unit_is_neos() {
		[ "$(head -n 1 "$NEO_NOTES_BIND_UNIT")" = "# written by neo-helper" ] &&
			[ "$(stat -c '%a %U:%G' "$NEO_NOTES_BIND_UNIT")" = "644 root:root" ]
	}
	# The mount as the neo process sees it (its own mount namespace): an NFS file system. The kernel prints the root of every NFS
	# mount as / and the source as the path of the mount's own root directory, so the bound folder reads FSROOT / and SOURCE
	# <server>:<export>/neo-notes (not FSROOT /neo-notes).
	notes_bind_visible_to_neo() {
		local neo_pid
		neo_pid="$(systemctl show neo.service --property MainPID --value)"
		[ "${neo_pid:-0}" -gt 0 ] || return 1
		# In neo's namespace the path can show several stacked entries (the ext4 bind that ReadWritePaths makes, then the NFS
		# mount twice): the last one is what neo sees, so that is the one judged.
		nsenter -t "$neo_pid" -m findmnt -n -o FSTYPE,FSROOT,SOURCE "$NEO_NOTES_MOUNT" 2>/dev/null | tail -n 1 | grep -Eq '^nfs4? +/ +[^ ]+:/.*/neo-notes$'
	}
	# Writable for neo while mounted, from inside neo's namespace.
	notes_bind_writable_for_neo() {
		local neo_pid
		neo_pid="$(systemctl show neo.service --property MainPID --value)"
		[ "${neo_pid:-0}" -gt 0 ] || return 1
		nsenter -t "$neo_pid" -m setsid --wait runuser -u "$NEO_USER" -- test -w "$NEO_NOTES_MOUNT"
	}
	# The mount point itself: a real folder (not a link), root:root, mode 0755 (nobody but root can write or rename in it), in a
	# parent that is root's too. While nothing is mounted there neo cannot write into it: Notes treats a missing bind as "down",
	# and this is the second lock behind that rule.
	notes_mount_point_is_roots() {
		[ -d "$NEO_NOTES_MOUNT" ] && [ ! -L "$NEO_NOTES_MOUNT" ] || return 1
		# a mounted folder shows the share's owner (the NAS's squashed user), so the owner test is for the bare folder, only when
		# nothing is mounted on it; with the bind live the mount point underneath cannot be seen and only the parent is judged
		if ! notes_mount_point_mounted; then
			[ "$(stat -c '%a %U:%G' "$NEO_NOTES_MOUNT")" = "755 root:root" ] || return 1
		fi
		# the parent is root's too and nobody but root can write in it (else the mount point could be renamed away)
		[ "$(stat -c '%U' "$(dirname "$NEO_NOTES_MOUNT")")" = root ] || return 1
		local parent_mode
		parent_mode="$(stat -c '%a' "$(dirname "$NEO_NOTES_MOUNT")")"
		[ $((8#$parent_mode & 8#022)) -eq 0 ]
	}
	# The bind unit has no [Install] section: neo-helper starts it after its checks and nothing mounts it at boot.
	notes_bind_unit_not_enabled() {
		# "static" (no [Install] section) is the right state and `is-enabled` exits 0 for it, hence the printed state
		! notes_bind_unit_enabled
	}
	# The unit of earlier builds (a bind onto a folder neo owned) must be gone.
	notes_legacy_unit_gone() {
		[ ! -e "$NEO_SYSTEMD_DIR/var-lib-neo-notesnas.mount" ]
	}
	notes_bind_dir_closed_when_unmounted() {
		if notes_mount_point_mounted; then return 0; fi
		! setsid --wait runuser -u "$NEO_USER" -- test -w "$NEO_NOTES_MOUNT"
	}
	check "$NEO_NOTES_MOUNT (the Notes mount point) is a root-owned folder outside $NEO_STATE" "it is missing, a link, not root:root 0755, or in a parent that is not root's or that others can write to: run install.sh again (stage 20 makes it)" notes_mount_point_is_roots
	check "the Notes bind unit of earlier builds (var-lib-neo-notesnas.mount) is gone" "it still exists: run install.sh again (stage 20 removes it) or by hand: systemctl disable --now var-lib-neo-notesnas.mount; rm $NEO_SYSTEMD_DIR/var-lib-neo-notesnas.mount" notes_legacy_unit_gone
	if [ -e "$NEO_NOTES_BIND_UNIT" ]; then
		check "the Notes bind unit is neod's, 0644 root:root" "var-lib-neonotesnas.mount lacks the neo-helper marker or has the wrong mode or owner" notes_bind_unit_is_neos
		check "the Notes bind unit is not enabled (no mount at boot without the helper's checks)" "it is enabled: an older build wrote it with an install section; choose the share again in the Notes app" notes_bind_unit_not_enabled
		if systemctl is-active --quiet var-lib-neonotesnas.mount; then
			check "the Notes folder of the share is mounted at $NEO_NOTES_MOUNT" "findmnt does not show it" findmnt -n "$NEO_NOTES_MOUNT"
			check "the Notes folder is visible inside neo.service's own mount namespace (nfs, source <export>/neo-notes)" "the bind exists on the host but not for the neod process: is / shared (mount --make-rshared /), does neo.service set PrivateMounts or MountFlags?" notes_bind_visible_to_neo
			check "the Notes folder is writable for $NEO_USER inside neo.service's mount namespace" "neo cannot write there: a NAS that squashes root or maps users needs an export that lets $NEO_USER (or its mapped account) write" notes_bind_writable_for_neo
		else
			warn_check "the Notes folder of the NAS share is not mounted (the share is down or was just changed); Notes waits for it"
		fi
	else
		info "no NAS share is chosen for the Notes app"
	fi
	check "an unmounted $NEO_NOTES_MOUNT is not writable by $NEO_USER (Notes never falls back to local disk)" "neo can write into the empty mount point" notes_bind_dir_closed_when_unmounted
	# Memory's mount point, built the same way (memory.bind.*): a root-owned folder neo cannot write into while nothing is there.
	memory_mount_point_is_roots() {
		[ -d "$NEO_MEMORY_MOUNT" ] && [ ! -L "$NEO_MEMORY_MOUNT" ] || return 1
		if memory_mount_point_mounted; then return 0; fi
		[ "$(stat -c '%a %U:%G' "$NEO_MEMORY_MOUNT")" = "755 root:root" ] &&
			! setsid --wait runuser -u "$NEO_USER" -- test -w "$NEO_MEMORY_MOUNT"
	}
	memory_bind_unit_is_neos() {
		[ "$(head -n 1 "$NEO_MEMORY_BIND_UNIT")" = "# written by neo-helper" ] &&
			[ "$(stat -c '%a %U:%G' "$NEO_MEMORY_BIND_UNIT")" = "644 root:root" ]
	}
	check "$NEO_MEMORY_MOUNT (the Memory mount point) is a root-owned folder neo cannot write into unmounted" "it is missing, a link or not root:root 0755: run install.sh again (stage 20 makes it)" memory_mount_point_is_roots
	if [ -e "$NEO_MEMORY_BIND_UNIT" ]; then
		check "the Memory bind unit is neod's, 0644 root:root" "var-lib-neomemorynas.mount lacks the neo-helper marker or has the wrong mode or owner" memory_bind_unit_is_neos
	fi
	# neo-helper reads a share's state inside its sandbox; a mount that systemd makes later only shows up there when / is shared.
	if [ "$(findmnt -no PROPAGATION / 2>/dev/null | head -n 1)" != shared ]; then
		warn_check "the root mount is not shared (mount --make-rshared /): neo-helper cannot see NFS shares inside its sandbox"
	fi
else
	info "nfs-common is not installed (install.sh --no-nas, or not yet)"
fi

# Drives (stage 63): the folder neo-helper mounts removable drives below, and the tools that partition and format them (optional parts:
# a missing one is reported, not failed).
NEO_MEDIA_ROOT=/media/neo
# The file that makes loop devices count as removable drives neo may format is a test aid (the real tests of Disk > Drives make it and
# take it away again). On a real install it must not be there: a dev run that left it would make loop devices formattable unnoticed.
drives_allow_loop_absent() {
	[ ! -e "$NEO_ETC/drives-allow-loop" ] && [ ! -L "$NEO_ETC/drives-allow-loop" ]
}
smartctl_verify
check "$NEO_ETC/drives-allow-loop (the loop-device test aid of Disk > Drives) is absent" "$NEO_ETC/drives-allow-loop exists: it makes loop devices formattable drives. Remove it (rm $NEO_ETC/drives-allow-loop) unless this is a test host" drives_allow_loop_absent
# The folders of removable drives are named after the drives' labels: $NEO_MEDIA_ROOT is a tmpfs (units/media-neo.mount), so they never reach
# the root disk and none outlives a reboot. A plain folder there (the unit did not start, or stage 63 did not run) is a FAIL.
media_root_is_tmpfs() {
	local line
	line="$(findmnt -n -o FSTYPE,OPTIONS -M "$NEO_MEDIA_ROOT" 2>/dev/null)" || return 1
	[ "${line%% *}" = tmpfs ] || return 1
	case ",${line#* }," in *,nosuid,*) ;; *) return 1 ;; esac
	case ",${line#* }," in *,nodev,*) ;; *) return 1 ;; esac
	case ",${line#* }," in *,noexec,*) ;; *) return 1 ;; esac
}
check "$NEO_MEDIA_ROOT is a tmpfs with nosuid, nodev and noexec (removable drives are mounted below it; the folder names never reach the root disk)" "$NEO_MEDIA_ROOT is not mounted as a tmpfs: run install.sh again (stage 63 installs and starts media-neo.mount; systemctl status media-neo.mount says why not)" media_root_is_tmpfs
check "$NEO_MEDIA_ROOT is 0755 root:root (removable drives are mounted below it)" "$NEO_MEDIA_ROOT is missing, or has the wrong mode or owner: run install.sh again (stage 63 makes it)" mode_is "$NEO_MEDIA_ROOT" 755 root:root
drives_tools=("mkfs.ext4 e2fsprogs making ext4" "sfdisk fdisk making partitions" "mkfs.exfat exfatprogs making exFAT" "mkfs.vfat dosfstools making FAT32"
	"nvme nvme-cli the firmware erase of an NVMe system disk")
# efibootmgr deletes the firmware entry of the old system disk after a system move: only a UEFI host has such entries
if [ -d /sys/firmware/efi ]; then
	drives_tools+=("efibootmgr efibootmgr removing the old disk's firmware entry")
fi
for drives_tool in "${drives_tools[@]}"; do
	read -r drives_bin drives_pkg drives_name <<<"$drives_tool"
	if [ -x "/usr/sbin/$drives_bin" ] || command -v "$drives_bin" >/dev/null 2>&1; then
		pass "drives: $drives_bin is installed (Disk > Drives uses it for $drives_name)"
	else
		info "drives: $drives_bin is not installed (optional, Disk > Drives uses it for $drives_name: apt-get install $drives_pkg)"
	fi
done

# Data disks (stage 63): the empty folders the disks are connected at are immutable, so nothing is written to the system disk in the place of a
# disk that is away. neod does not use a place without that, so it is a warning: no fault of this version. Prints a line per place that is not so.
data_disk_places_open() { # <slot root>
	local n dir
	for n in 1 2 3 4 5 6 7 8; do
		dir="$1/disk$n"
		# under a disk that is connected the folder cannot be seen from here
		! data_disk_mounted "$dir" || continue
		if [ -L "$dir" ] || [ ! -d "$dir" ]; then
			echo "$dir is missing"
		elif [ -n "$(ls -A -- "$dir")" ]; then
			echo "$dir holds something on the system disk: move it away"
		elif ! lsattr -d -- "$dir" 2>/dev/null | cut -d' ' -f1 | grep -q i; then
			echo "$dir is not protected"
		fi
	done
}
data_disks_open="$(data_disk_places_open /srv/disks)"
if [ -z "$data_disks_open" ]; then
	pass "data disks: the empty folders below /srv/disks are protected (nothing is written there while a disk is away)"
else
	while read -r data_disks_line; do
		warn_check "data disks: $data_disks_line. neod does not use that place; run install.sh again"
	done <<<"$data_disks_open"
fi
# The keys of encrypted data disks: there only once such a disk was set up.
if [ -e "$NEO_ETC/disk-keys" ]; then
	check "$NEO_ETC/disk-keys is 0700 root:root (the keys of the encrypted data disks)" "$NEO_ETC/disk-keys has the wrong mode or owner: others can read what opens the data disks. Run: chown root:root $NEO_ETC/disk-keys && chmod 0700 $NEO_ETC/disk-keys" mode_is "$NEO_ETC/disk-keys" 700 root:root
fi

# Backup tools (stage 64): rsync copies the files of another server into neo's mirror (an optional part: reported, not failed).
if command -v rsync >/dev/null 2>&1; then
	pass "backup tools: rsync is installed (Backups > Other servers can copy from another server)"
else
	info "backup tools: rsync is not installed, so Backups > Other servers cannot copy from another server (optional: apt-get install rsync)"
fi

# VM backups (the helper writes a machine's UEFI and TPM state back into these two libvirt folders, nowhere else).
# Stage 65 makes them (a neo-helper that started without one cannot write there, and the unit cannot see it later).
for fw_dir in /var/lib/libvirt/qemu/nvram /var/lib/libvirt/swtpm; do
	check "$fw_dir exists (VM backups restore firmware state there)" "$fw_dir is missing: run install.sh again (stage 65 makes it)" test -d "$fw_dir"
done
kept_firmware_verify

# Background jobs: the polkit rule for neo-job-* units (the file the release ships) and the jobs directory.
check "polkit rule is 0644 root:root" "$NEO_POLKIT_RULE is missing, or has the wrong mode or owner" mode_is "$NEO_POLKIT_RULE" 644 root:root
check "polkit rule has the content of this release" "$NEO_POLKIT_RULE differs from install/polkit/50-neo-jobs.rules" \
	cmp -s "$HERE/polkit/50-neo-jobs.rules" "$NEO_POLKIT_RULE"
check "jobs directory is 0700 neo:neo" "$NEO_JOBS_DIR is missing, or has the wrong mode or owner" mode_is "$NEO_JOBS_DIR" 700 "$NEO_USER:$NEO_USER"

# The LAN bridge: only when the installer (or the owner) set NEO_BRIDGE=br0.
no_bridge_change_pending() {
	[ ! -e "$NEO_NET_STATE/pending" ]
}
check "no bridge change is waiting for confirmation" "a bridge change was applied and is not confirmed: run sudo neo-net-confirm from a new ssh session or the old network configuration comes back, then run install.sh again" no_bridge_change_pending
br0_has_ipv4() {
	[ -n "$(ip -4 -o addr show dev br0)" ]
}
if [ "$(env_get "$NEO_ENV_FILE" NEO_BRIDGE)" = br0 ]; then
	check "br0 exists" "no bridge named br0" test -d /sys/class/net/br0/bridge
	check "br0 has the MAC of its single port" "br0 has no port of its own, several, or one with another MAC (VM taps do not count)" bash "$HERE/net/br0-port.sh" /sys
	check "br0 has an IPv4 address" "br0 has no IPv4 address" br0_has_ipv4
	# A DHCP address needs its client alive, in a unit that lasts (networking.service, or neo-net-ifup from a bridge change).
	if grep -Eq '^[[:space:]]*iface[[:space:]]+br0[[:space:]]+inet[[:space:]]+dhcp([[:space:]]|$)' /etc/network/interfaces 2>/dev/null; then
		check "br0's DHCP client runs" "no DHCP client (dhcpcd, dhclient or udhcpc) serves br0: its address goes when the lease runs out, with no renewal" bash "$HERE/net/br0-dhcp.sh" client-running
		check "br0's DHCP client is in a persistent unit" "br0's DHCP client is not in networking.service or neo-net-ifup, so it stops with its unit" bash "$HERE/net/br0-dhcp.sh" client-persistent
		if ! bash "$HERE/net/br0-dhcp.sh" lease-half-left; then
			warn_check "br0's lease has less than half its time left and no renewal happened: its DHCP client may be gone"
		fi
	fi
else
	info "no br0: VMs can use NAT only"
fi

# Docker: only when stage 72 ran (NEO_DOCKER=1 in neo.env; --no-docker leaves it out).
restic_image_is_pinned() {
	[[ "$(env_get "$NEO_ENV_FILE" NEO_RESTIC_IMAGE)" =~ ^[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]]
}
# Its images are on a data disk that is not connected or does not work: Docker cannot run, which is no fault of this version, so nothing is rolled back for it.
if [ "$(env_get "$NEO_ENV_FILE" NEO_DOCKER)" = 1 ] && ! docker info >/dev/null 2>&1 && docker_away="$(docker_store_away)"; then
	warn_check "Docker does not run: its images are on the data disk at /srv/disks/$docker_away, which is not connected or does not work. Nothing about Docker was checked. Connect the disk, or use the system disk again (neod: Disk > Drives, or: sudo neo disks docker system)"
elif [ "$(env_get "$NEO_ENV_FILE" NEO_DOCKER)" = 1 ]; then
	docker_engine_verify
	icloud_dir_verify
	takeout_dir_verify
	icloud_image_verify
	takeout_image_verify
	docker_state_verify
	check "neo.env pins the restic image by digest (Docker backups)" "NEO_RESTIC_IMAGE in $NEO_ENV_FILE" restic_image_is_pinned
	if ! docker image inspect "$(env_get "$NEO_ENV_FILE" NEO_RESTIC_IMAGE)" >/dev/null 2>&1; then
		info "the restic image is not pulled yet; Docker backups pull it at the first backup"
	fi
else
	info "docker: not installed by neod (--no-docker), so no stacks"
fi

# ---- the encrypted state volume (stage 58, 89): dormant without /etc/neo/state-lock.conf ----
state_lock_dropins_present() {
	local unit flag missing=0
	while read -r unit flag; do
		case "$unit" in '' | '#'*) continue ;; esac
		state_lock_unit_installed "$unit" || continue
		if ! cmp -s "$HERE/state-lock/dropin.conf" "$NEO_SYSTEMD_DIR/$unit.d/50-neo-state.conf"; then
			printf 'no drop-in for %s\n' "$unit" >&2
			missing=1
		fi
	done <"$NEO_STATE_LOCK_LIB/units.list"
	# the real DNS units stop the locked resolver themselves (review N1)
	for unit in lan ts; do
		state_lock_unit_installed "neo-dns-$unit.service" || continue
		if ! cmp -s "$HERE/state-lock/dns-handover-$unit.conf" "$NEO_SYSTEMD_DIR/neo-dns-$unit.service.d/51-neo-dns-handover.conf"; then
			printf 'no handover drop-in for neo-dns-%s.service\n' "$unit" >&2
			missing=1
		fi
	done
	[ "$missing" -eq 0 ]
}
# Not enabled: a unit that needs the volume is wanted by neo-unlocked.target only. `systemctl is-enabled` looks at every [Install]
# link (neo-flows-marks.service is also WantedBy ssh, tailscaled, docker and libvirtd), not only multi-user.target and sockets.target.
state_lock_units_not_in_multi_user() {
	local unit flag bad=0
	while read -r unit flag; do
		case "$unit" in '' | '#'*) continue ;; esac
		[ "$flag" != ondemand ] || continue
		state_lock_unit_installed "$unit" || continue
		if state_lock_unit_enabled_for_boot "$unit"; then
			printf '%s is still enabled: it starts at every boot, also while the host is locked\n' "$unit" >&2
			bad=1
		fi
		[ -e "$NEO_SYSTEMD_DIR/neo-unlocked.target.wants/$unit" ] || { printf '%s is not wanted by neo-unlocked.target\n' "$unit" >&2; bad=1; }
	done <"$NEO_STATE_LOCK_LIB/units.list"
	[ "$bad" -eq 0 ]
}
# neo Drop's public socket is also WantedBy=neo.service (a plain `systemctl start neo` starts it again after PartOf stopped it). rewire.sh puts
# that link back after `systemctl disable` took it away with the one in sockets.target (final review M1). Only neo.service may start it, and neo
# itself starts at the unlock only.
state_lock_drop_socket_wanted_by_neo() {
	state_lock_unit_installed neo-drop-public.socket || return 0
	[ -e "$NEO_SYSTEMD_DIR/neo.service.wants/neo-drop-public.socket" ] || {
		printf 'neo-drop-public.socket is not wanted by neo.service: a plain stop and start of neod leaves Drop'"'"'s public socket down (rewire.sh adds the link)\n' >&2
		return 1
	}
}
# The same for the socket of the sign-in from outside (WantedBy=sockets.target neo.service).
state_lock_signin_socket_wanted_by_neo() {
	state_lock_unit_installed neo-signin-public.socket || return 0
	[ -e "$NEO_SYSTEMD_DIR/neo.service.wants/neo-signin-public.socket" ] || {
		printf 'neo-signin-public.socket is not wanted by neo.service: a plain stop and start of neod leaves the public sign-in down (rewire.sh adds the link)\n' >&2
		return 1
	}
}
# Swap pages are plaintext: the only swap is the volume's swapfile (a partition, a GPT auto-swap or the old /swapfile would keep
# pages of neo, docker and the VMs on the readable disk). zram is in memory.
state_lock_swap_only_in_volume() {
	local name bad=0
	while read -r name; do
		case "$name" in '' | "$NEO_STATE_MOUNT/swapfile" | /dev/zram*) continue ;; esac
		printf 'swap is on %s, which is not in the encrypted volume\n' "$name" >&2
		bad=1
	done < <(swapon --show=NAME --noheadings 2>/dev/null || true)
	[ "$bad" -eq 0 ]
}
# check_output <name> <function>: like check, but the lines the function prints become the reason.
check_output() {
	local name="$1" out
	if out="$("$2" 2>&1)"; then pass "$name"; else fail "$name" "$(printf '%s' "$out" | tr '\n' ';')"; fi
}
if state_lock_configured; then
	check "the default target is neo-locked.target" "systemctl get-default" test "$(systemctl get-default)" = neo-locked.target
	check "neo-unlock-open.socket is enabled and listening" "systemctl status neo-unlock-open.socket" systemctl is-active --quiet neo-unlock-open.socket
	check "neo-unlock-open.socket starts at boot" "systemctl is-enabled neo-unlock-open.socket" systemctl is-enabled --quiet neo-unlock-open.socket
	check "neo-unlock-web.service starts at boot (while locked)" "systemctl is-enabled neo-unlock-web.service" systemctl is-enabled --quiet neo-unlock-web.service
	check_output "every unit that needs the volume has the drop-in 50-neo-state.conf" state_lock_dropins_present
	check_output "those units are not enabled, and wanted by neo-unlocked.target" state_lock_units_not_in_multi_user
	check_output "neo-signin-public.socket is wanted by neo.service (a plain start of neo starts it)" state_lock_signin_socket_wanted_by_neo
	check_output "neo-drop-public.socket is wanted by neo.service (a plain start of neo starts it)" state_lock_drop_socket_wanted_by_neo
	check_output "no other unit pulls a unit that needs the volume in at boot" state_lock_stray_dependents
	check "every state path is bound from the volume (binds.sh check)" "$NEO_STATE_LOCK_LIB/binds.sh check" "$NEO_STATE_LOCK_LIB/binds.sh" check
	check "the group $NEO_STATE_LOCK_GROUP exists" "getent group $NEO_STATE_LOCK_GROUP" getent group "$NEO_STATE_LOCK_GROUP"
	check "$NEO_UNLOCK_TLS_DIR is 0750 root:$NEO_STATE_LOCK_GROUP" "missing, or wrong mode or owner" mode_is "$NEO_UNLOCK_TLS_DIR" 750 "root:$NEO_STATE_LOCK_GROUP"
	# The locked-mode DNS (the lock page's name only): the units wait for neo-locked.target, neo writes their files in this folder.
	for dns_locked in neo-dns-locked-lan neo-dns-locked-ts; do
		check "$dns_locked.service starts while the host is locked" "systemctl is-enabled $dns_locked.service" systemctl is-enabled --quiet "$dns_locked.service"
	done
	if getent group "$NEO_DNS_USER" >/dev/null; then
		check "$NEO_UNLOCK_DNS_DIR is 2750 $NEO_USER:$NEO_DNS_USER" "missing, or wrong mode or owner" mode_is "$NEO_UNLOCK_DNS_DIR" 2750 "$NEO_USER:$NEO_DNS_USER"
	fi
	# After the next reboot only ssh and the lock page are reachable: both depend on files on the readable root.
	check_output "the host can be reached after a reboot: ssh keys on the root, the lock page certificate" state_lock_lockout_problems
	if state_lock_ssh_keys_differ; then
		warn_check "the ssh keys of $NEO_SSH_AUTH_DIR differ from ~/.ssh/authorized_keys of the login user (the copy is made once; ssh uses the copy while the host is locked)"
	fi
	check_output "the only swap is the swapfile of the volume" state_lock_swap_only_in_volume
	if ! pipefs_note="$(state_lock_pipefs_below_binds)"; then
		warn_check "$pipefs_note"
	fi
	check_output "no state path holds anything on the root below its bind" state_lock_root_below_binds
	check_output "the recovery key folder is 0700 root and its files 0600 root" state_lock_recovery_modes
else
	info "state lock: not configured (the encrypted state volume is not in use)"
fi

# ---- the preboot unlock environment (stage 80): the tools and the initramfs hook are always installed; they do nothing without /etc/neo/preboot.conf ----
preboot_tools_installed() {
	local f
	for f in /usr/local/lib/neo/preboot/lib.sh /usr/local/lib/neo/preboot/common.sh /usr/local/lib/neo/preboot/allow-list.txt \
		/usr/local/lib/neo/preboot/inplace-lib.sh /usr/local/lib/neo/preboot/inplace-journal.sh /usr/local/lib/neo/preboot/reencrypt-run.sh \
		/usr/local/lib/neo/preboot/neo-preboot /etc/initramfs-tools/hooks/neo-preboot \
		/etc/initramfs-tools/scripts/init-premount/neo-preboot /etc/initramfs-tools/scripts/local-top/neo-preboot \
		/etc/initramfs-tools/scripts/init-bottom/neo-preboot /etc/initramfs/post-update.d/neo-preboot-check; do
		[ -f "$f" ] || {
			echo "$f is missing"
			return 1
		}
	done
	[ -x /usr/local/sbin/neo-preboot ]
}
# Without the config the hook ends at once and copies nothing: a plain host's images stay what they were.
preboot_hook_dormant() {
	local out rc=0
	out="$(DESTDIR=/nonexistent sh /etc/initramfs-tools/hooks/neo-preboot 2>&1)" || rc=$?
	[ "$rc" -eq 0 ] && [ -z "$out" ]
}
check_output "the preboot tools and the initramfs hook are installed" preboot_tools_installed
preboot_kernel_hooks_installed() {
	local d
	for d in postinst.d postrm.d; do
		[ -x "/etc/kernel/$d/zzz-neo-preboot-pin" ] || {
			echo "/etc/kernel/$d/zzz-neo-preboot-pin is missing: a new kernel would not be pinned after update-grub"
			return 1
		}
	done
}
if [ -f /etc/neo/preboot.conf ]; then
	check_output "the kernel hooks that pin GRUB after update-grub are installed" preboot_kernel_hooks_installed
	check "neo-preboot check passes (the default kernel's initramfs holds the unlock environment and nothing forbidden)" "neo-preboot check" /usr/local/sbin/neo-preboot check
	check "neo-preboot-refresh.path is enabled" "systemctl is-enabled neo-preboot-refresh.path" systemctl is-enabled --quiet neo-preboot-refresh.path
	check "neo-preboot-refresh.timer is enabled" "systemctl is-enabled neo-preboot-refresh.timer" systemctl is-enabled --quiet neo-preboot-refresh.timer
else
	check "the initramfs hook is dormant (no /etc/neo/preboot.conf: it copies nothing into an image)" "the hook does something without the config" preboot_hook_dormant
	info "preboot encryption: not configured (the disk is not encrypted at boot)"
fi

echo
printf 'verify: %d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
