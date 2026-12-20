# shellcheck shell=bash disable=SC2034
# Stage 74: neo Drop's two services (docs/superpowers/plans/2026-11-27-drop.md).
#   neo-drop-files.service   the confined process that does every file operation of Drop (it sees two folders and nothing else)
#   neo-drop-public.service  the only part that faces the internet: the pages of the links, as a DynamicUser with no file, no
#                            secret and no IP address, talking to neo over /run/neo-drop/api.sock
#   neo-drop-public.socket   the socket Caddy dials (/run/neo-drop-public.sock, owner neo-caddy, mode 0600); systemd passes it to
#                            the public service, so the service needs no port and makes no socket. The user neo-caddy is made
#                            here when it does not exist yet (stage 75 makes the same account and finds it).
# The socket is the group neo-drop's: systemd-tmpfiles makes /run/neo-drop owner neo, group neo-drop, mode 2710 (install/tmpfiles/
# neo-drop.conf, installed by stage 50 and again here; not a RuntimeDirectory of neo.service, because systemd would reset the mode and the owner at the
# start of every command of that unit). The setgid bit makes the socket neo creates there group neo-drop, mode 0660, and the public
# service (SupplementaryGroups=neo-drop) is the only other thing that can open it. The neo user is not in the group: it needs no
# part of it. The folder with the confined process's socket inside it (files/, 0700) stays neo's alone.
#
# The units are enabled here and started by stage 90 (the socket too), once neo answers: the file process needs the links neo makes when it
# starts, and the public service asks neo for its hostname. Until the owner publishes a hostname the public service answers
# nothing at all (the tunnel does not even send it requests).

# The group and the runtime folder, now and at every boot (stage 50 did this before neo.service was installed; it runs every time
# here too, cheap, and repairs a folder that was removed or one an earlier build left at neo:neo 0711).
ensure_drop_runtime_folder

# The local Drop folders: neo's own, mode 0700 (neo makes them too on first use; here they exist before the first start, so a
# check of their mode and owner has something to look at). An existing folder keeps its files: install -d changes only the mode.
install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_DROP_DIR" "$NEO_DROP_STAGING"

# The mount points the file process's unit binds the Drop folders onto. They are root's and empty: with nothing bound they hold
# nothing, and systemd binds over them before the process starts.
# shellcheck disable=SC2086  # the list is words by design
install -d -m 0755 -o root -g root "$NEO_DROP_MOUNT_ROOT" $NEO_DROP_MOUNTS

# The owner of the socket Caddy dials: the socket unit cannot start without this user.
gateway_ensure_account "$NEO_CADDY_USER"

drop_changed=0
for unit in neo-drop-files.service neo-drop-public.service neo-drop-public.socket; do
	if ! cmp -s "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"; then
		install -m 0644 -o root -g root "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"
		drop_changed=1
	fi
done
if [ "$drop_changed" -eq 1 ]; then
	systemctl daemon-reload
	log "installed the Drop services"
fi
systemctl enable --quiet neo-drop-files.service neo-drop-public.service neo-drop-public.socket
# A changed unit applies to a running service after a restart (neo's own restart does it for the units that are PartOf it). The socket
# unit applies its owner and mode only when systemd makes the socket, so it is restarted too; that stops the public service (it needs the
# socket), which is then started again here, because verify.sh and Caddy expect it up and nothing else would start it before the next
# guest connects.
if [ "$drop_changed" -eq 1 ]; then
	drop_public_active=0
	if systemctl is-active --quiet neo-drop-public.service; then
		drop_public_active=1
	fi
	for unit in neo-drop-files.service neo-drop-public.socket; do
		if systemctl is-active --quiet "$unit"; then
			systemctl try-restart --no-block "$unit"
		fi
	done
	if [ "$drop_public_active" -eq 1 ]; then
		systemctl restart --no-block neo-drop-public.service
	fi
else
	log "drop: no change"
fi
