# shellcheck shell=bash disable=SC2034
# Stage 50: the systemd unit, enabled for boot. Starting it is the job of the last stage.

# neo Drop's runtime folder (and its group) before the unit is installed: neo.service names /run/neo-drop in ReadWritePaths= (with a
# "-", so a missing folder costs Drop and not the panel), and an update that fails after this stage starts neo.service again
# (install/update/run.sh) and must find the folder as the new unit expects it. Stage 74 does the same work again.
ensure_drop_runtime_folder
# the same for the public sign-in: neo.service names /run/neo-signin too
ensure_signin_runtime_folder

if ! cmp -s "$HERE/units/neo.service" "$NEO_UNIT"; then
	install -m 0644 -o root -g root "$HERE/units/neo.service" "$NEO_UNIT"
	systemctl daemon-reload
	NEO_RESTART=1
fi
systemctl enable --quiet neo.service
