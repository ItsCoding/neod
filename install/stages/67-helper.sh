# shellcheck shell=bash disable=SC2034
# Stage 67: neo-helper, the small root daemon behind /run/neo-helper/helper.sock (4.1m). It answers a fixed list of read
# operations (the QEMU log of a machine, the header of a disk image) for the neo user; see install/units/neo-helper.service
# for what it may do. Socket activation: the socket is enabled and listening, the service starts on the first request and
# ends after 60 s without one, so it holds no state. Nothing here needs polkit.

# What the helper runs to rename the server (Settings > Date, time & name). Root's, so that nobody else can change what runs.
install -d -m 0755 -o root -g root "${NEO_HOST_LIB%/*}" "$NEO_HOST_LIB"
if ! cmp -s "$HERE/host/set-name.sh" "$NEO_HOST_LIB/set-name.sh" ||
	[ "$(stat -c '%a %U:%G' "$NEO_HOST_LIB/set-name.sh")" != "755 root:root" ]; then
	install -m 0755 -o root -g root "$HERE/host/set-name.sh" "$NEO_HOST_LIB/set-name.sh"
	log "installed $NEO_HOST_LIB/set-name.sh"
fi

helper_changed=0
for unit in neo-helper.socket neo-helper.service; do
	if ! cmp -s "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"; then
		install -m 0644 -o root -g root "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"
		helper_changed=1
	fi
done
if [ "$helper_changed" -eq 1 ]; then
	systemctl daemon-reload
	log "installed neo-helper.socket and neo-helper.service"
fi
systemctl enable --quiet neo-helper.socket
if [ "$helper_changed" -eq 1 ] || ! systemctl is-active --quiet neo-helper.socket; then
	# A changed socket unit only applies after a restart of the socket.
	systemctl restart neo-helper.socket
fi
# The socket file keeps the group number it was made with. When the neo group was deleted and made again (another number),
# the socket would belong to a group that no longer exists: make systemd create it again.
if [ -S "$NEO_HELPER_RUN/helper.sock" ] && [ "$(stat -c %G "$NEO_HELPER_RUN/helper.sock")" != "$NEO_USER" ]; then
	systemctl restart neo-helper.socket
fi
# The directory is the neo group by number: after an uninstall and install on the same boot the group is new, and the
# directory (made by systemd with the group of the old install) would still name the old one.
if [ -d "$NEO_HELPER_RUN" ]; then
	chgrp "$NEO_USER" "$NEO_HELPER_RUN"
fi
# A running helper still has the code of the release before this one (it ends by itself within a minute): the next
# request must start the new one.
systemctl stop neo-helper.service 2>/dev/null || true

if [ "$helper_changed" -eq 0 ]; then
	log "helper: no change"
fi
