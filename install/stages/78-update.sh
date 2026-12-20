# shellcheck shell=bash disable=SC2034
# Stage 78: neo's self-update (Settings > Updates > neo). Two things, both root's:
#   /var/lib/neo-update   where neo-helper (root) unpacks the release the owner uploaded (staged/), and where the installer's
#                         status.json and install.log are kept. Root-owned 0755: neo reads status.json and the log, and cannot
#                         write anything here. `staged/` is 0700 and is made by the helper, never by this stage.
#   /usr/local/lib/neo/update/{run.sh,rollback.sh,lib.sh}
#                         the fixed commands of the transient unit `neo-update` that neo-helper starts (neo.update.apply and
#                         neo.update.rollback). They are installed from the release being installed, so an update replaces
#                         them for the next one; a run that is in progress keeps its open copy of run.sh (install writes a new
#                         file, it does not edit the old one in place).
# status.json, install.log and staged/ are never touched here: an update runs this stage from inside its own run.

NEO_UPDATE_ROOT_DIR=/var/lib/neo-update
NEO_UPDATE_LIB_DIR=/usr/local/lib/neo/update

update_changed=0
if [ ! -d "$NEO_UPDATE_ROOT_DIR" ] || [ -L "$NEO_UPDATE_ROOT_DIR" ] ||
	[ "$(stat -c '%a %U:%G' "$NEO_UPDATE_ROOT_DIR")" != "755 root:root" ]; then
	[ ! -L "$NEO_UPDATE_ROOT_DIR" ] || die "$NEO_UPDATE_ROOT_DIR is a symbolic link; remove it and run the installer again"
	install -d -m 0755 -o root -g root "$NEO_UPDATE_ROOT_DIR"
	update_changed=1
fi
install -d -m 0755 -o root -g root /usr/local/lib/neo "$NEO_UPDATE_LIB_DIR"
for update_script in run.sh rollback.sh lib.sh; do
	if ! cmp -s "$HERE/update/$update_script" "$NEO_UPDATE_LIB_DIR/$update_script" ||
		[ "$(stat -c '%a %U:%G' "$NEO_UPDATE_LIB_DIR/$update_script")" != "755 root:root" ]; then
		install -m 0755 -o root -g root "$HERE/update/$update_script" "$NEO_UPDATE_LIB_DIR/$update_script"
		update_changed=1
	fi
done
if [ "$update_changed" -eq 1 ]; then
	# A helper that is running was started before /var/lib/neo-update was writable for it (the unit names it with a leading "-"
	# so that it starts without it): the next request must start a fresh one.
	systemctl stop neo-helper.service 2>/dev/null || true
	log "self-update: $NEO_UPDATE_ROOT_DIR and $NEO_UPDATE_LIB_DIR are in place"
else
	log "self-update: no change"
fi
