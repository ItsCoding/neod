# shellcheck shell=bash disable=SC2034
# Stage 20: the neo system user, its directories and /etc/neo/neo.env.

if ! getent passwd "$NEO_USER" >/dev/null; then
	useradd --system --user-group --home-dir "$NEO_STATE" --no-create-home --shell /usr/sbin/nologin "$NEO_USER"
fi

install -d -m 0755 -o root -g root "$NEO_OPT" "$NEO_OPT/releases"
install -d -m 0750 -o "$NEO_USER" -g "$NEO_USER" "$NEO_STATE"
# A worker (second box) has no panel settings, no Notes folder and no catalog: its neo.env holds the host mode and the role, which is
# written once. /etc/neo is 0751 there: the login user's terminal key lives in /etc/neo/ssh and sshd reads it as that user, so the folder
# must be passable (not listable) for everyone; neo.env itself stays 0640 root:neo.
if neo_is_worker; then
	install -d -m 0751 -o root -g "$NEO_USER" "$NEO_ETC"
	if [ ! -e "$NEO_ENV_FILE" ]; then
		install -m 0640 -o root -g "$NEO_USER" /dev/null "$NEO_ENV_FILE"
	fi
	env_add_missing "$NEO_ENV_FILE" NEO_HOST real
	env_add_missing "$NEO_ENV_FILE" NEO_ROLE worker
	chown root:"$NEO_USER" "$NEO_ENV_FILE"
	chmod 0640 "$NEO_ENV_FILE"
	# Stage 72 brings Docker, but the group is joined here: a session of the agent keeps the groups it started with, and box 1 may
	# open one as soon as stage 40 has switched the release. Docker's package takes over a group docker that is there already.
	if [ "${NO_DOCKER:-0}" -ne 1 ]; then
		getent group docker >/dev/null || groupadd --system docker
		[[ " $(id -nG "$NEO_USER") " == *" docker "* ]] || usermod -aG docker "$NEO_USER"
	fi
	return 0
fi
install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_STATE/catalog"
# Where a restore of neod's own backup leaves the stored conversations for neod to take over. Made here too, and whether Memory
# is on or not: the restore makes a folder that is missing as root's, and neod could not read it. neo owns the folder above, so
# a link in its place is not followed.
[ -L "$NEO_STATE/memory-restored" ] || install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_STATE/memory-restored"
install -d -m 0750 -o root -g "$NEO_USER" "$NEO_ETC"
# The mount point of the Notes folder of a NAS share (neo-helper mounts onto it as root, so it is root's, not neo's, and it must
# exist before neo.service starts: its ReadWritePaths names it). Mode 0755: with nothing mounted neo cannot write into it.
# Not touched while the share is mounted on it (an upgrade runs with the bind live; see ensure_notes_mount_point).
ensure_notes_mount_point
# The same for Memory's folder on a NAS share (neo.service's ReadWritePaths names it too).
ensure_memory_mount_point
# Earlier builds bound the Notes folder onto /var/lib/neo/notesnas, a folder neo owns (root would mount onto a place neo
# controls), and enabled the unit. Take it down and delete it when neo-helper wrote it; neo asks the helper for the bind again
# when it starts. The current unit was once written with an install section too: it is only started now, never enabled.
if [ -e "$NEO_LEGACY_NOTES_UNIT" ]; then
	if [ "$(head -n 1 "$NEO_LEGACY_NOTES_UNIT")" = "# written by neo-helper" ]; then
		log "removing the Notes bind unit of an earlier build (var-lib-neo-notesnas.mount)"
		systemctl disable --now var-lib-neo-notesnas.mount 2>/dev/null || warn "var-lib-neo-notesnas.mount could not be stopped (busy?); it is deleted anyway and goes at the next boot"
		rm -f "$NEO_LEGACY_NOTES_UNIT"
		systemctl daemon-reload
	else
		warn "$NEO_LEGACY_NOTES_UNIT was not written by neo-helper and stays"
	fi
fi
if [ -e "$NEO_NOTES_BIND_UNIT" ] && [ "$(head -n 1 "$NEO_NOTES_BIND_UNIT")" = "# written by neo-helper" ] &&
	notes_bind_unit_enabled; then
	systemctl disable var-lib-neonotesnas.mount 2>/dev/null || true
fi

# An existing neo.env is kept: only keys it lacks are added, so the owner's edits and an earlier --bind/--port stay.
if [ ! -e "$NEO_ENV_FILE" ]; then
	install -m 0640 -o root -g "$NEO_USER" /dev/null "$NEO_ENV_FILE"
fi

# A flag that differs from a value already in neo.env is not applied (the file wins); say so.
warn_if_kept() {
	local have
	have="$(env_get "$NEO_ENV_FILE" "$1")"
	if [ -n "$have" ] && [ "$have" != "$3" ]; then
		warn "$1 stays $have as in $NEO_ENV_FILE; $2 asked for $3. Edit the file and run systemctl restart neo to change it."
	fi
}
[ "$PORT_GIVEN" -eq 0 ] || warn_if_kept NEO_PORT --port "$PORT"
[ "$BIND_GIVEN" -eq 0 ] || warn_if_kept NEO_BIND --bind "$BIND"

origins=()
ip="$(primary_ip)"
hosts=("$ip" "$(hostname)" localhost)
# Reached through an ssh tunnel on a loopback-only install: the browser says 127.0.0.1.
[[ "$BIND" != 127.* ]] || hosts+=(127.0.0.1)
for host in "${hosts[@]}"; do
	[[ "$host" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || continue
	origin="http://$host:$PORT"
	case " ${origins[*]:-} " in *" $origin "*) continue ;; esac
	origins+=("$origin")
done
origin_list="$(IFS=,; printf '%s' "${origins[*]}")"

env_add_missing "$NEO_ENV_FILE" NEO_HOST real
env_add_missing "$NEO_ENV_FILE" NEO_DB "$NEO_STATE/neo.db"
env_add_missing "$NEO_ENV_FILE" NEO_PORT "$PORT"
env_add_missing "$NEO_ENV_FILE" NEO_BIND "$BIND"
env_add_missing "$NEO_ENV_FILE" NEO_ORIGINS "$origin_list"
# The default of a fresh install (phase 2c): everything the release builds. --skip-gateway leaves out what needs the gateway
# (names, DNS, a web address per machine), --no-nas what needs a share (Settings > Storage, backups). Older defaults become
# this one: phase 0 wrote exactly "home", phase 1 exactly "home,terminal,settings", phase 2 exactly the list below; any
# other value is the owner's and keeps its names and order; only names new to this host are appended (NEO_FEATURES_OFFERED, below).
NEO_PHASE2_FEATURES=home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,terminal,terminal.vms,settings
# Phase 2c's default (exactly this string, or this string without what a flag leaves out) becomes the one below; Docker
# (phase 3) is part of it: stacks, git, the tunnel, NAS folders and backups. A value the owner edited stays as it is.
NEO_2C_FEATURES=home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,machines.qemu-log,machines.web-address,machines.backups,terminal,terminal.vms,settings,settings.network,settings.storage,settings.backups,gateway,gateway.lan-dns
NEO_3_FEATURES=home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,machines.qemu-log,machines.web-address,machines.backups,terminal,terminal.vms,settings,settings.network,settings.storage,settings.backups,gateway,gateway.lan-dns,docker,docker.git,docker.tunnel,docker.nas,docker.backups
# The Desktop view (owner decision, M7: on for new installs and upgrades) is part of the default below; since the classic layout
# went away the shell is the only interface and `desktop` is on for every host (see the end of this block). An install whose value
# is exactly phase 3's default (or that string without what a flag leaves out) gets the two names; a value the owner edited stays.
NEO_DESKTOP_FEATURES=home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,machines.qemu-log,machines.web-address,machines.backups,terminal,terminal.vms,settings,settings.network,settings.storage,settings.backups,gateway,gateway.lan-dns,docker,docker.git,docker.tunnel,docker.nas,docker.backups,desktop,desktop.services
# The Notes app (`notes`) is on by default like the desktop features: an install whose value is exactly the default of the
# Desktop view (or that string without what a flag leaves out) gets the new name; a value the owner edited stays.
# Settings > Updates (`updates`) is on by default the same way: the default of the Notes era (the string below) becomes the
# one after it. The Activity app (`activity`) follows the same rule; a value the owner edited stays (add the names by hand).
NEO_NOTES_FEATURES=home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,machines.qemu-log,machines.web-address,machines.backups,terminal,terminal.vms,settings,settings.network,settings.storage,settings.backups,gateway,gateway.lan-dns,docker,docker.git,docker.tunnel,docker.nas,docker.backups,desktop,desktop.services,notes
# The Activity app's default (the Notes era's list with `updates` and `activity`): an install whose value is exactly this (or that
# string without what a flag leaves out) gets the Assistant app; a value the owner edited stays.
NEO_ACTIVITY_FEATURES=home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,machines.qemu-log,machines.web-address,machines.backups,terminal,terminal.vms,settings,settings.network,settings.storage,settings.backups,gateway,gateway.lan-dns,docker,docker.git,docker.tunnel,docker.nas,docker.backups,desktop,desktop.services,notes,updates,activity
# The Assistant's default (the Activity era's list with `assistant`): an install whose value is exactly this (or that string without
# what a flag leaves out) gets the saved servers of the Terminal; a value the owner edited stays.
NEO_ASSISTANT_FEATURES=home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,machines.qemu-log,machines.web-address,machines.backups,terminal,terminal.vms,settings,settings.network,settings.storage,settings.backups,gateway,gateway.lan-dns,docker,docker.git,docker.tunnel,docker.nas,docker.backups,desktop,desktop.services,notes,updates,activity,assistant
# Saved ssh servers (`terminal.servers`) are on by default: the list below is the default of new installs.
NEO_ALL_FEATURES=home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,machines.qemu-log,machines.web-address,machines.backups,terminal,terminal.vms,settings,settings.network,settings.storage,settings.backups,gateway,gateway.lan-dns,docker,docker.git,docker.tunnel,docker.nas,docker.backups,desktop,desktop.services,notes,updates,activity,assistant,terminal.servers
# Prints the comma list $1 without the names in the other arguments.
features_without() {
	local list=",$1,"
	shift
	local name
	for name in "$@"; do list="${list//,$name,/,}"; done
	list="${list#,}"
	printf '%s' "${list%,}"
}
# Prints the default list $1 as the flags of this run leave it: --skip-gateway takes out what needs the gateway (the tunnel
# too: its names and the panel's address come from it), --no-nas what needs a share (the NAS folders and the backups of
# Docker as well), --no-cloudflared the tunnel, --no-docker everything of Docker.
default_features() {
	local list="$1"
	if [ "${SKIP_GATEWAY:-0}" -eq 1 ]; then
		list="$(features_without "$list" gateway gateway.lan-dns settings.network machines.web-address docker.tunnel desktop.services)"
	fi
	if [ "${NO_NAS:-0}" -eq 1 ]; then
		list="$(features_without "$list" settings.storage machines.backups settings.backups docker.nas docker.backups)"
	fi
	if [ "${NO_CLOUDFLARED:-0}" -eq 1 ]; then
		list="$(features_without "$list" docker.tunnel)"
	fi
	if [ "${NO_DOCKER:-0}" -eq 1 ]; then
		list="$(features_without "$list" docker docker.git docker.tunnel docker.nas docker.backups)"
	fi
	printf '%s' "$list"
}
NEO_DEFAULT_FEATURES="$(default_features "$NEO_ALL_FEATURES")"
NEO_2C_DEFAULT_FEATURES="$(default_features "$NEO_2C_FEATURES")"
NEO_3_DEFAULT_FEATURES="$(default_features "$NEO_3_FEATURES")"
NEO_DESKTOP_DEFAULT_FEATURES="$(default_features "$NEO_DESKTOP_FEATURES")"
NEO_NOTES_DEFAULT_FEATURES="$(default_features "$NEO_NOTES_FEATURES")"
NEO_ACTIVITY_DEFAULT_FEATURES="$(default_features "$NEO_ACTIVITY_FEATURES")"
NEO_ASSISTANT_DEFAULT_FEATURES="$(default_features "$NEO_ASSISTANT_FEATURES")"
# NEO_FEATURES_OFFERED remembers which default names this host was offered. A default name that is neither in it nor in
# NEO_FEATURES is new and is switched on once, also in an edited list; a name in it that the list lacks was taken out by the
# owner or left out by a flag, and stays out. A host without the line: a fresh one is offered the whole default, an earlier
# install was offered the default before `terminal.servers`. Only such an install has an untouched older default list to
# replace (older_list): later, a list the owner took names out of can look exactly like one.
offered="$NEO_ALL_FEATURES"
older_list=""
if grep -q '^NEO_FEATURES_OFFERED=' "$NEO_ENV_FILE"; then
	offered="$(env_get "$NEO_ENV_FILE" NEO_FEATURES_OFFERED)"
	offered="${offered//[\"\' ]/}"
elif grep -q '^NEO_FEATURES=' "$NEO_ENV_FILE"; then
	offered="$NEO_ASSISTANT_FEATURES"
	older_list="$(env_get "$NEO_ENV_FILE" NEO_FEATURES)"
fi
env_add_missing "$NEO_ENV_FILE" NEO_FEATURES "$NEO_DEFAULT_FEATURES"
case "$older_list" in
home | home,terminal,settings | "$NEO_PHASE2_FEATURES" | "$NEO_2C_FEATURES" | "$NEO_2C_DEFAULT_FEATURES" | "$NEO_3_FEATURES" | "$NEO_3_DEFAULT_FEATURES" | "$NEO_DESKTOP_FEATURES" | "$NEO_DESKTOP_DEFAULT_FEATURES" | "$NEO_NOTES_FEATURES" | "$NEO_NOTES_DEFAULT_FEATURES" | "$NEO_ACTIVITY_FEATURES" | "$NEO_ACTIVITY_DEFAULT_FEATURES" | "$NEO_ASSISTANT_FEATURES" | "$NEO_ASSISTANT_DEFAULT_FEATURES")
	env_set "$NEO_ENV_FILE" NEO_FEATURES "$NEO_DEFAULT_FEATURES"
	;;
esac
# The shell keeps the owner's choices (Open at start, accent, Dock, the apps of the Dock) on the server, in the `desktop` feature:
# every host has it, so a list the owner edited gets that one name too (not desktop.services, which stays the owner's or the flags'
# choice). Running the installer again changes nothing once it is there.
# A hand-written value may be quoted or have blanks (NEO_FEATURES="home, desktop"): systemd and neo read it as home,desktop, so
# the test does too.
features_now="$(env_get "$NEO_ENV_FILE" NEO_FEATURES)"
features_now="${features_now//[\"\' ]/}"
case ",$features_now," in
*,desktop,*) ;;
*)
	log "NEO_FEATURES in $NEO_ENV_FILE lacks desktop: adding it (the shell's settings live there)"
	env_set "$NEO_ENV_FILE" NEO_FEATURES "${features_now:+$features_now,}desktop"
	;;
esac
# The new names go to the end; what is there stays, in its order. The whole default then counts as offered, also what a flag of
# this run leaves out, so a later run without the flag does not add it.
features_now="$(env_get "$NEO_ENV_FILE" NEO_FEATURES)"
features_now="${features_now//[\"\' ]/}"
new_features=""
IFS=, read -ra names <<<"$NEO_DEFAULT_FEATURES"
for name in "${names[@]}"; do
	[[ ",$offered,$features_now," == *",$name,"* ]] || new_features="${new_features:+$new_features,}$name"
done
if [ -n "$new_features" ]; then
	log "NEO_FEATURES in $NEO_ENV_FILE: switching on new features: $new_features"
	env_set "$NEO_ENV_FILE" NEO_FEATURES "${features_now:+$features_now,}$new_features"
fi
IFS=, read -ra names <<<"$NEO_ALL_FEATURES"
for name in "${names[@]}"; do
	[[ ",$offered," == *",$name,"* ]] || offered="${offered:+$offered,}$name"
done
env_set "$NEO_ENV_FILE" NEO_FEATURES_OFFERED "$offered"
# The release keeps the built web app in web/, not where the server looks by default.
env_add_missing "$NEO_ENV_FILE" NEO_WEB_DIST "$NEO_OPT/current/web"

chown root:"$NEO_USER" "$NEO_ENV_FILE"
chmod 0640 "$NEO_ENV_FILE"
