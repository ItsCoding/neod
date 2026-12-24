# shellcheck shell=bash disable=SC2034
# Stage 69: Settings > Updates (apt) and the host updates of auto-update. neo-helper starts eight FIXED systemd units that run
# apt-get (or needrestart) as root outside its own sandbox (it cannot run apt-get there: no network, a read-only file system,
# no setuid):
#   neo-apt-check, neo-apt-upgrade, neo-apt-simulate, neo-apt-security-on, neo-apt-security-off,
#   neo-apt-upgrade-list, neo-apt-needrestart, neo-apt-restart-services (auto-update)
# They have no [Install] section (nothing starts them at boot) and the helper names them from an enum, so nothing the caller
# sends reaches their command lines. The one value that reaches a unit is the package list of neo-apt-upgrade-list: the helper
# checks it against the last check and writes it to NEO_APT_DIR, and the unit's fixed script (installed here) checks it again.
# This stage installs the units, the configuration file the "automatic security updates" unit copies (root-owned, so neo
# cannot change what root copies), the script of neo-apt-upgrade-list, needrestart's configuration that keeps it away from
# neo's own services, and the directories the units and the helper write to.
#
# NEO_APT_DIR is root:root 0755 and outside /var/lib/neo on purpose: neo can read the logs through the helper, never write
# there (a file neo could replace by a link must not be the target of a root unit's output). NEO_APT_BUNDLES, inside it, is
# root:root 0700: the host bundles of auto-update (a copy of /etc and the package list) hold secrets, and only root reads them.
# neo-helper.service lists NEO_APT_DIR in ReadWritePaths with a leading "-": a path that does not exist when the helper starts
# stays read-only for that process, so this stage makes it before the helper runs (and stops a running helper below).

NEO_APT_DIR=/var/lib/neo-apt
NEO_APT_BUNDLES=/var/lib/neo-apt/auto-update
NEO_APT_SHARE=/usr/share/neo/apt
NEO_NEEDRESTART_CONF_DIR=/etc/needrestart/conf.d
apt_units=(neo-apt-check.service neo-apt-upgrade.service neo-apt-simulate.service neo-apt-security-on.service neo-apt-security-off.service neo-apt-upgrade-list.service neo-apt-needrestart.service neo-apt-restart-services.service)

apt_changed=0
install -d -m 0755 -o root -g root "$NEO_APT_DIR" "$NEO_APT_SHARE"
# A directory that existed before keeps its content but gets the owner and mode this stage expects.
chown root:root "$NEO_APT_DIR"
chmod 0755 "$NEO_APT_DIR"
install -d -m 0700 -o root -g root "$NEO_APT_BUNDLES"
chown root:root "$NEO_APT_BUNDLES"
chmod 0700 "$NEO_APT_BUNDLES"

for conf in 52neo-security-updates 52neo-security-updates.off; do
	if ! cmp -s "$HERE/apt/$conf" "$NEO_APT_SHARE/$conf"; then
		install -m 0644 -o root -g root "$HERE/apt/$conf" "$NEO_APT_SHARE/$conf"
		apt_changed=1
	fi
done
# The scripts the package-list and check units run as root: 0755 root, never writable by neo.
for script in neo-apt-upgrade-list.sh neo-apt-security-kernel.sh; do
	if ! cmp -s "$HERE/apt/$script" "$NEO_APT_SHARE/$script"; then
		install -m 0755 -o root -g root "$HERE/apt/$script" "$NEO_APT_SHARE/$script"
		apt_changed=1
	fi
done
# needrestart (optional package): keep it from restarting neo's own units. The folder is made here when the package is not
# installed (yet): needrestart reads every *.conf in it, so a needrestart the owner installs later honours the file from its
# first run (dpkg is fine with a folder that is already there). Uninstall removes the file and the folder when it is empty.
install -d -m 0755 -o root -g root "$NEO_NEEDRESTART_CONF_DIR"
if ! cmp -s "$HERE/apt/needrestart-neo.conf" "$NEO_NEEDRESTART_CONF_DIR/neo.conf"; then
	install -m 0644 -o root -g root "$HERE/apt/needrestart-neo.conf" "$NEO_NEEDRESTART_CONF_DIR/neo.conf"
	apt_changed=1
fi
for unit in "${apt_units[@]}"; do
	if ! cmp -s "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"; then
		install -m 0644 -o root -g root "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"
		apt_changed=1
	fi
done
if [ "$apt_changed" -eq 1 ]; then
	systemctl daemon-reload
	# A running helper has the sandbox of the unit file before this one (its ReadWritePaths); the next request starts a new one.
	systemctl stop neo-helper.service 2>/dev/null || true
	log "installed the apt update units (Settings > Updates, auto-update)"
else
	log "apt updates: no change"
fi
