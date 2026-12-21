# shellcheck shell=bash
# Shared by run.sh and rollback.sh (the scripts of neo's self-update, installed to /usr/local/lib/neo/update by stage 78).
# Sourced, never run. Every path can be moved by an environment variable so the tests can run the scripts against a temporary
# tree; the unit that starts them (neo-update, made by the root helper) sets none of them.

NEO_UPDATE_ROOT="${NEO_UPDATE_ROOT:-/var/lib/neo-update}"
NEO_UPDATE_OPT="${NEO_UPDATE_OPT:-/opt/neo}"
NEO_UPDATE_STATE="${NEO_UPDATE_STATE:-/var/lib/neo}"
NEO_UPDATE_ENV="${NEO_UPDATE_ENV:-/etc/neo/neo.env}"
NEO_UPDATE_SYSTEMD="${NEO_UPDATE_SYSTEMD:-/etc/systemd/system}"
NEO_UPDATE_USER="${NEO_UPDATE_USER:-neo}"
NEO_UPDATE_RUN_ID_RE='^[0-9a-f]{16}$'
# The same shape the installer accepts for VERSION and the rollback names (stage 10, packages/shared ReleaseVersion).
NEO_UPDATE_VERSION_RE='^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$'

update_say() {
	printf '%s neo-update: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

# update_json_text <text>: the text with what would break a JSON string taken out (quotes, backslashes, control characters).
update_json_text() {
	# tr, not ${text//...}: the pattern syntax for a backslash differs between bash 3 and 5
	printf '%s' "$1" | tr -d '\000-\037\177' | tr '\\"' " '" | cut -c1-280
}

# update_status <run id> <kind> <state> <exit code or -> <version> <message or ->: replaces status.json (readable by neo, written by
# root only). Same shape as NeoRunStatusFile in packages/shared/src/neo-update.ts.
update_status() {
	local run_id="$1" kind="$2" state="$3" code="$4" version="$5" message="$6"
	local file="$NEO_UPDATE_ROOT/status.json" tmp="$NEO_UPDATE_ROOT/.status.json.tmp" code_json message_json
	if [ "$code" = - ]; then code_json=null; else code_json="$code"; fi
	if [ "$message" = - ]; then message_json=null; else message_json="\"$(update_json_text "$message")\""; fi
	rm -f "$tmp"
	(
		umask 022
		printf '{"runId":"%s","kind":"%s","state":"%s","exitCode":%s,"version":"%s","message":%s,"at":%s}\n' \
			"$run_id" "$kind" "$state" "$code_json" "$version" "$message_json" "$(($(date +%s) * 1000))" >"$tmp"
	)
	chmod 0644 "$tmp"
	mv -f "$tmp" "$file"
}

# Probes, one function each so a test can replace them.
update_have_cmd() { command -v "$1" >/dev/null 2>&1; }
update_have_file() { [ -e "$1" ]; }
# Whether this host is a worker (second box): it has no neo.service, no panel and no /healthz.
update_is_worker() { grep -qx 'NEO_ROLE=worker' "$NEO_UPDATE_ENV" 2>/dev/null; }

# update_flags: the flags to run install.sh with, one per line.
#
# install.sh keeps no record of the flags of the first install, and running it again without them would install what the owner
# left out (Docker, the gateway, NFS support, Tailscale, cloudflared) and, worse, move the NIC into a bridge, which needs an ssh
# confirmation nobody can give from a unit. So an update never touches the bridge or downloads the virtio-win ISO, and it
# leaves out every optional part that is not on the host now. Network flows is the exception that has no file or command to
# look for (a host that never ran stage 79 must get it): stage 79 records an opt-out as NEO_NETFLOWS=off in neo.env.
update_flags() {
	printf '%s\n' --yes --skip-bridge --no-virtio-win
	# The role of a host is written once (NEO_ROLE=worker in neo.env; a panel has no line). An update passes it on, so the installer
	# never puts the panel on a worker. A worker's own keys stay: the installer keeps the files in /etc/neo/ssh when it gets none.
	if update_is_worker; then printf '%s\n' --role worker; fi
	update_have_cmd docker || printf '%s\n' --no-docker
	update_have_file "$NEO_UPDATE_SYSTEMD/neo-caddy.service" || printf '%s\n' --skip-gateway
	update_have_file "$NEO_UPDATE_SYSTEMD/neo-cloudflared.service" || printf '%s\n' --no-cloudflared
	update_have_cmd mount.nfs || printf '%s\n' --no-nas
	update_have_cmd tailscale || printf '%s\n' --no-tailscale
	# a host with no marker (never saw stage 79) is not an opt-out: its first update installs network flows
	if grep -qx 'NEO_NETFLOWS=off' "$NEO_UPDATE_ENV" 2>/dev/null; then printf '%s\n' --no-netflows; fi
	if grep -qx 'NEO_VM_ACCEL=tcg' "$NEO_UPDATE_ENV" 2>/dev/null; then printf '%s\n' --allow-tcg; fi
}

# update_root_owned <path> <type: d|f>: exists, is not a link, is root's and nobody else can write it.
update_root_owned() {
	local path="$1" type="$2" owner mode
	[ ! -L "$path" ] || return 1
	if [ "$type" = d ]; then [ -d "$path" ] || return 1; else [ -f "$path" ] || return 1; fi
	# GNU stat on the host, BSD stat where the tests run
	owner="$(stat -c '%u' "$path" 2>/dev/null || stat -f '%u' "$path")"
	mode="$(stat -c '%a' "$path" 2>/dev/null || stat -f '%Lp' "$path")"
	[ "$owner" = "${NEO_UPDATE_ROOT_UID:-0}" ] || return 1
	[ "$((8#$mode & 8#022))" -eq 0 ]
}
