# shellcheck shell=bash disable=SC2034
# Shared by run.sh and rollback.sh (the scripts of neo's self-update, installed to /usr/local/lib/neo/update by stage 78).
# Sourced, never run. Every path can be moved by an environment variable so the tests can run the scripts against a temporary
# tree, but ONLY while NEO_UPDATE_TEST_MARKER names a file whose content is the line below (the unit tests make one in their
# temporary folder; no host has one). Anywhere else (a root shell with a leftover variable, `sudo -E neo update ...`) the
# variables are dropped before they are read, so they cannot move a path or weaken an ownership check. Stage 78 has the same test
# for its two paths and keys.sh for the two variables it reads.
if [ "$(head -c 64 "${NEO_UPDATE_TEST_MARKER:-/nonexistent}" 2>/dev/null)" != "neo-update-test-only" ]; then
	unset NEO_UPDATE_ROOT NEO_UPDATE_OPT NEO_UPDATE_STATE NEO_UPDATE_ENV NEO_UPDATE_SYSTEMD NEO_UPDATE_USER NEO_UPDATE_ROOT_UID \
		NEO_UPDATE_HEALTH_SECONDS NEO_UPDATE_HEALTH_AGAIN NEO_UPDATE_KEYS NEO_UPDATE_HOST_KEYS NEO_UPDATE_ROOT_DIR NEO_UPDATE_LIB_DIR \
		NEO_UPDATE_AGENT NEO_UPDATE_PREBOOT_CONF NEO_UPDATE_PREBOOT_BIN
fi

NEO_UPDATE_ROOT="${NEO_UPDATE_ROOT:-/var/lib/neo-update}"
NEO_UPDATE_OPT="${NEO_UPDATE_OPT:-/opt/neo}"
NEO_UPDATE_STATE="${NEO_UPDATE_STATE:-/var/lib/neo}"
NEO_UPDATE_ENV="${NEO_UPDATE_ENV:-/etc/neo/neo.env}"
NEO_UPDATE_SYSTEMD="${NEO_UPDATE_SYSTEMD:-/etc/systemd/system}"
NEO_UPDATE_USER="${NEO_UPDATE_USER:-neo}"
NEO_UPDATE_PREBOOT_CONF="${NEO_UPDATE_PREBOOT_CONF:-/etc/neo/preboot.conf}"
NEO_UPDATE_PREBOOT_BIN="${NEO_UPDATE_PREBOOT_BIN:-/usr/local/sbin/neo-preboot}"
# The forced command of box 1's key on a worker (install stage 59): `neo-agent` says hello with the release it runs, then waits.
NEO_UPDATE_AGENT="${NEO_UPDATE_AGENT:-/opt/neo/bin/neo-agent}"
NEO_UPDATE_RUN_ID_RE='^[0-9a-f]{16}$'
# The same shape the installer accepts for VERSION and the rollback names (stage 10, packages/shared ReleaseVersion).
NEO_UPDATE_VERSION_RE='^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$'

update_say() {
	printf '%s neo-update: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

# update_preboot_refresh: on an encrypted host the initramfs images carry a copy of neod's node and of the unlock program (docs/encrypted-state.md).
# Called once the new release answers with its own version: an image built earlier would carry a program that was never proven. A rebuild that
# fails never fails the update: neo-preboot holds a reboot back where it has to, and the refresh timer tries again.
update_preboot_refresh() {
	[ -f "$NEO_UPDATE_PREBOOT_CONF" ] || return 0
	update_say "rebuilding the unlock environment's initramfs images for $1"
	"$NEO_UPDATE_PREBOOT_BIN" refresh --now ||
		update_say "the unlock environment's images could not be rebuilt or did not pass their check; look at the Encryption card (Settings > Sign-in security) before a reboot. The daily check tries again (sudo neo-preboot refresh --now)"
	return 0
}

# update_preboot_hold <release>: after a rollback the images may carry the node and unlock program of the release that was left, which can be the reason
# for the rollback. The hold keeps the reboot button back and makes the next refresh build every image; it ends when each one was built and passed.
update_preboot_hold() {
	[ -f "$NEO_UPDATE_PREBOOT_CONF" ] || return 0
	"$NEO_UPDATE_PREBOOT_BIN" build-failed "neod was rolled back to $1: the initramfs images are being built again" ||
		update_say "the reboot could not be held back; look at the Encryption card (Settings > Sign-in security) before a reboot (sudo neo-preboot refresh --now)"
	return 0
}

# update_json_text <text>: the text with what would break a JSON string taken out (quotes, backslashes, control characters).
update_json_text() {
	# tr, not ${text//...}: the pattern syntax for a backslash differs between bash 3 and 5
	printf '%s' "$1" | tr -d '\000-\037\177' | tr '\\"' " '" | cut -c1-280
}

# update_status <run id> <kind> <state> <exit code or -> <version> <message or ->: replaces status.json (readable by neo, written by
# root only). Same shape as NeoRunStatusFile in packages/shared/src/neo-update.ts.
#
# Signed updates add optional fields, written when the UPDATE_* variables below are set (run.sh sets them once from what the
# helper's `apply` wrote, so every later status keeps them): UPDATE_FROM, UPDATE_FROM_MIGRATIONS, UPDATE_TO_MIGRATIONS,
# UPDATE_CHANNEL, UPDATE_KEY_ID, UPDATE_REASON, UPDATE_RESTORE_DB (true|false). A value of the wrong shape is left out.
update_status() {
	local run_id="$1" kind="$2" state="$3" code="$4" version="$5" message="$6"
	local file="$NEO_UPDATE_ROOT/status.json" tmp="$NEO_UPDATE_ROOT/.status.json.tmp" code_json message_json extras
	if [ "$code" = - ]; then code_json=null; else code_json="$code"; fi
	if [ "$message" = - ]; then message_json=null; else message_json="\"$(update_json_text "$message")\""; fi
	extras="$(update_status_extras)"
	rm -f "$tmp"
	(
		umask 022
		printf '{"runId":"%s","kind":"%s","state":"%s","exitCode":%s,"version":"%s","message":%s,"at":%s%s}\n' \
			"$run_id" "$kind" "$state" "$code_json" "$version" "$message_json" "$(($(date +%s) * 1000))" "$extras" >"$tmp"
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
	# A worker says it in neo.env (NEO_DOCKER): 0 is the owner's no, 1 with no docker command is a Docker the owner removed, and no
	# line is a box from before a worker had Docker, which gets it with this update.
	if update_is_worker; then
		if grep -qx 'NEO_DOCKER=0' "$NEO_UPDATE_ENV" 2>/dev/null ||
			{ grep -qx 'NEO_DOCKER=1' "$NEO_UPDATE_ENV" 2>/dev/null && ! update_have_cmd docker; }; then
			printf '%s\n' --no-docker
		fi
	else
		update_have_cmd docker || printf '%s\n' --no-docker
	fi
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

# ---- signed updates (spec 3.7): the pieces run.sh, rollback.sh and recover.sh share ------------------------------------------
# Kept in this one block so the second box's worker role (update_health_ok is what it replaces) merges without touching the rest.

NEO_UPDATE_HEALTH_SECONDS="${NEO_UPDATE_HEALTH_SECONDS:-120}"
NEO_UPDATE_HEALTH_AGAIN="${NEO_UPDATE_HEALTH_AGAIN:-30}"
NEO_UPDATE_KEEP_BUILDS=2

# update_status_extras: the optional fields of status.json as `,"name":value` text, from the UPDATE_* variables.
update_status_extras() {
	local out=""
	if [[ "${UPDATE_FROM:-}" =~ $NEO_UPDATE_VERSION_RE ]]; then out="$out,\"from\":\"$UPDATE_FROM\""; fi
	if [[ "${UPDATE_FROM_MIGRATIONS:-}" =~ ^[0-9]{1,9}$ ]]; then out="$out,\"fromMigrations\":$UPDATE_FROM_MIGRATIONS"; fi
	if [[ "${UPDATE_TO_MIGRATIONS:-}" =~ ^[0-9]{1,9}$ ]]; then out="$out,\"toMigrations\":$UPDATE_TO_MIGRATIONS"; fi
	case "${UPDATE_CHANNEL:-}" in release | beta | nightly | local) out="$out,\"channel\":\"$UPDATE_CHANNEL\"" ;; esac
	if [[ "${UPDATE_KEY_ID:-}" =~ ^[0-9A-F]{16}$ ]]; then out="$out,\"keyId\":\"$UPDATE_KEY_ID\""; fi
	if [ -n "${UPDATE_REASON:-}" ]; then out="$out,\"reason\":\"$(update_json_text "$UPDATE_REASON")\""; fi
	case "${UPDATE_RESTORE_DB:-}" in true | false) out="$out,\"restoreDatabase\":$UPDATE_RESTORE_DB" ;; esac
	printf '%s' "$out"
}

# update_json_field <file> <name>: a string or number field of one of the one-line JSON files root writes (status.json,
# staged.json, highest.json); empty when it is not there. The values are checked by the caller before use.
update_json_field() {
	local file="$1" name="$2" text value
	text="$(head -c 4096 "$file" 2>/dev/null)" || return 1
	value="$(printf '%s' "$text" | sed -n "s/.*\"$name\":\"\([^\"]*\)\".*/\1/p" | head -n 1)"
	if [ -z "$value" ]; then
		value="$(printf '%s' "$text" | sed -n "s/.*\"$name\":\([0-9][0-9]*\).*/\1/p" | head -n 1)"
	fi
	if [ -z "$value" ]; then
		value="$(printf '%s' "$text" | sed -nE "s/.*\"$name\":(true|false).*/\1/p" | head -n 1)"
	fi
	printf '%s' "$value"
}

# update_journal_count <_journal.json>: the number of migrations a release lists.
update_journal_count() {
	grep -o '"idx"' "$1" 2>/dev/null | wc -l | tr -d ' '
}

# update_healthz_says <version>: neod is active and /healthz answers with that version.
update_healthz_says() {
	local version="$1" port bind hosts host body got
	systemctl is-active --quiet neo.service || return 1
	port="$(sed -n 's/^NEO_PORT=//p' "$NEO_UPDATE_ENV" 2>/dev/null | tail -n 1)"
	bind="$(sed -n 's/^NEO_BIND=//p' "$NEO_UPDATE_ENV" 2>/dev/null | tail -n 1)"
	hosts=(127.0.0.1)
	case "$bind" in '' | 0.0.0.0 | :: | 127.0.0.1) ;; *) hosts+=("$bind") ;; esac
	for host in "${hosts[@]}"; do
		body="$(curl -fsS --max-time 2 "http://$host:${port:-8080}/healthz" 2>/dev/null)" || continue
		got="$(printf '%s' "$body" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p' | head -n 1)"
		if [ "$got" = "$version" ]; then return 0; fi
	done
	return 1
}

# update_agent_says <version>: on a worker, the agent of the active release answers with that release. It is started the way sshd
# starts it for box 1 (as the service user, through the forced command) with nothing on stdin: it says hello (one JSON line with the
# release it runs) and leaves. A worker has no panel and no /healthz; the agent is what box 1 talks to, so this is what "up" means.
update_agent_says() {
	local version="$1" hello got
	hello="$(runuser -u "$NEO_UPDATE_USER" -- "$NEO_UPDATE_AGENT" </dev/null 2>/dev/null | head -n 1)" || return 1
	got="$(printf '%s' "$hello" | sed -n 's/.*"release":"\([^"]*\)".*/\1/p' | head -n 1)"
	[ "$got" = "$version" ]
}

# update_health_ok <version> <seconds>: the health gate after an install. Neod must answer with <version> within <seconds>, and
# answer again, still with that version, NEO_UPDATE_HEALTH_AGAIN seconds later. The ONE function that decides this: a worker box
# (no panel, no /healthz) asks the agent instead (update_agent_says), the same two times.
update_health_ok() {
	local version="$1" seconds="${2:-$NEO_UPDATE_HEALTH_SECONDS}" i=0 says=update_healthz_says
	if update_is_worker; then says=update_agent_says; fi
	while [ "$i" -lt "$seconds" ]; do
		if "$says" "$version"; then
			sleep "$NEO_UPDATE_HEALTH_AGAIN"
			"$says" "$version"
			return $?
		fi
		sleep 1
		i=$((i + 1))
	done
	return 1
}

# update_write_highest <version>: root's record of the highest version installed here (0644, replaced atomically).
update_write_highest() {
	local file="$NEO_UPDATE_ROOT/highest.json" tmp="$NEO_UPDATE_ROOT/.highest.json.tmp"
	rm -f "$tmp"
	(
		umask 022
		printf '{"version":"%s"}\n' "$1" >"$tmp"
	)
	chmod 0644 "$tmp"
	mv -f "$tmp" "$file"
}

# update_clear_staged: removes what `stage` left for a run (the unpacked tree, the record and the three signed files). Called at
# every end of a run, so a failed or undone run leaves neither hundreds of MB behind nor something `apply` could start later: the
# record goes first. The next update stages again. Never fails.
update_clear_staged() {
	rm -f "$NEO_UPDATE_ROOT/staged.json"
	rm -rf "$NEO_UPDATE_ROOT/staged" "$NEO_UPDATE_ROOT/staged-files"
	return 0
}

# update_keep_build <version>: moves the three signed files `stage` kept (staged-files/) to kept/<version>/ (root 0755, files
# 0644) and keeps the newest NEO_UPDATE_KEEP_BUILDS versions (by the time they were kept). Never fails the update.
update_keep_build() {
	local version="$1" files="$NEO_UPDATE_ROOT/staged-files" kept="$NEO_UPDATE_ROOT/kept" dir file count=0 name
	update_root_owned "$files" d || {
		update_say "no signed files to keep (staged-files is missing or not root's)"
		return 0
	}
	[[ "$version" =~ $NEO_UPDATE_VERSION_RE ]] || return 0
	if [ -L "$kept" ]; then
		update_say "kept is a link; not keeping this build"
		return 0
	fi
	install -d -m 0755 -o root -g root "$kept" || return 0
	dir="$kept/$version"
	rm -rf "$dir.partial" "$dir"
	install -d -m 0755 -o root -g root "$dir.partial" || return 0
	for file in "$files"/*; do
		[ -f "$file" ] && [ ! -L "$file" ] || continue
		mv -f "$file" "$dir.partial/${file##*/}" && chmod 0644 "$dir.partial/${file##*/}" || {
			rm -rf "$dir.partial"
			return 0
		}
	done
	mv "$dir.partial" "$dir" && touch "$dir"
	rm -rf "$files"
	while IFS= read -r name; do
		[[ "$name" =~ $NEO_UPDATE_VERSION_RE ]] || continue
		[ -d "$kept/$name" ] && [ ! -L "$kept/$name" ] || continue
		count=$((count + 1))
		if [ "$count" -gt "$NEO_UPDATE_KEEP_BUILDS" ]; then rm -rf "${kept:?}/$name"; fi
	done < <(ls -1t "$kept" 2>/dev/null)
	update_say "kept the signed build of $version in $dir"
}

# update_note_signed_out <run id>: rollback.sh leaves word that an undo signed everybody out, for whoever writes the status.
update_note_signed_out() {
	(
		umask 022
		printf '%s\n' "$1" >"$NEO_UPDATE_ROOT/signed-out"
	) 2>/dev/null || true
}

# update_signed_out_text <run id>: the sentence a status of an undo ends with when it signed everybody out; else nothing.
update_signed_out_text() {
	local note="$NEO_UPDATE_ROOT/signed-out"
	update_root_owned "$note" f && [ "$(head -c 17 "$note" 2>/dev/null | tr -d '\n')" = "$1" ] || return 0
	printf '%s' ". Everybody was signed out: approve each browser again; API tokens and guests are off"
}

# update_undo <run id> <from release> <with-db|no-db> <reason> <version> [--boot]: the one automatic undo of an update that did not
# stay up: rollback.sh --auto, then the run's status says `rolled-back` (or `failed`, naming the command for the owner when going
# back failed too). Never runs twice, never loops. Returns 0 when the old release is back.
update_undo() {
	local run_id="$1" from="$2" mode="$3" reason="$4" version="$5" flag="${6:---auto}" here marker
	here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
	# A worker has no database: there is no copy to put back, whatever the migrations of the two releases say.
	if update_is_worker; then mode=no-db; fi
	marker="$NEO_UPDATE_ROOT/undoing"
	update_say "undoing the update: $reason"
	# While the undo runs, the status still says `running`. The marker is what lets recover.sh tell a restart in the middle of the
	# undo (the old release is back, the new one ran) from a restart before the new release was ever switched to.
	(
		umask 022
		printf '%s\n' "$run_id" >"$marker"
	) 2>/dev/null || true
	local rc=0 again="sudo neo update rollback $from"
	# an older release on the newer database would not start where the two differ
	[ "$mode" != with-db ] || again="$again --with-db"
	bash "$here/rollback.sh" "$run_id" "$from" "$mode" "$flag" || rc=$?
	local signed
	signed="$(update_signed_out_text "$run_id")"
	if [ "$rc" -eq 0 ]; then
		UPDATE_REASON="$reason"
		update_status "$run_id" update rolled-back - "$version" "The update was undone and $from is running again$signed"
		rm -f "$marker"
		return 0
	fi
	UPDATE_REASON="$reason; going back failed: run '$again'"
	if [ "$rc" -eq 6 ]; then
		# the long sentence has no room beside this one (a status message is cut at 280 characters)
		update_status "$run_id" update failed - "$version" "The update failed, and going back could not switch the release: $version still runs, on the database from before the update. Run: $again${signed:+. All are signed out}"
	else
		update_status "$run_id" update failed - "$version" "The update failed and going back also failed"
	fi
	rm -f "$marker"
	return 1
}

# update_undo_started <run id>: true when update_undo of this run was started and did not finish (the marker is root's and names it).
update_undo_started() {
	local marker="$NEO_UPDATE_ROOT/undoing"
	update_root_owned "$marker" f || return 1
	[ "$(head -c 17 "$marker" 2>/dev/null | tr -d '\n')" = "$1" ]
}
