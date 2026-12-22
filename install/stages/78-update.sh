# shellcheck shell=bash disable=SC2034
# Stage 78: neo's self-update (Settings > Updates > neo). Root's side of it:
#   /var/lib/neo-update   where neo-helper (root) unpacks the release that was downloaded and checked (staged/, staged.json,
#                         staged-files/), and where the installer's status.json, highest.json and install.log are kept.
#                         Root-owned 0755: neo reads status.json and the log, and cannot write anything here. `staged/` is 0700 and
#                         is made by the helper, never by this stage. `kept/` (root 0755) holds the signed files of the newest 2
#                         installed builds (run.sh moves them there after a healthy update; the second box reads them).
#   /usr/local/lib/neo/update/{run.sh,rollback.sh,recover.sh,cli.sh,lib.sh,keys.sh}
#                         the fixed commands of the transient unit `neo-update` that neo-helper starts (neo.update.apply and
#                         neo.update.rollback), the boot-time recovery and the root commands of `neo update`. They are installed
#                         from the release being installed, so an update replaces them for the next one; a run that is in
#                         progress keeps its open copy of run.sh (install writes a new file, it does not edit the old one in place).
#   /usr/local/lib/neo/update/keys/{*.pub,nightly/*.pub}
#                         the release keys (spec 3.7), made equal to `install/update/keys/` of this release: keys are added,
#                         replaced and removed. The release must carry exactly the keys of its list `install/update/trusted-keys.txt`
#                         (id, file and scope) or this stage stops: a test key, a stray file or a nightly key in the top folder
#                         never gets onto a host. /etc/neo/update-keys.d (the dev target's test key) is neither made nor read here.
#   neo-update-recover.service
#                         enabled, not started: at boot it finishes or undoes an update that a restart of the host interrupted.
# status.json, install.log, staged/, staged.json, staged-files/, highest.json and kept/ are never touched here: an update runs this
# stage from inside its own run. There is no policy file and no way to allow an unsigned build.

# Test-only overrides (the two paths, the root uid, the host key folder and the two folders of the hardware check below): dropped unless NEO_UPDATE_TEST_MARKER names a file
# with the one line below (the same test as lib.sh). The installer runs with `set -u`: nothing is unset after these two are set.
if [ "$(head -c 64 "${NEO_UPDATE_TEST_MARKER:-/nonexistent}" 2>/dev/null)" != "neo-update-test-only" ]; then
	unset NEO_UPDATE_ROOT_DIR NEO_UPDATE_LIB_DIR NEO_UPDATE_ROOT_UID NEO_UPDATE_HOST_KEYS NEO_HWCHECK_DIR NEO_HWCHECK_SHARE
fi
NEO_UPDATE_ROOT_DIR="${NEO_UPDATE_ROOT_DIR:-/var/lib/neo-update}"
NEO_UPDATE_LIB_DIR="${NEO_UPDATE_LIB_DIR:-/usr/local/lib/neo/update}"

# shellcheck source=../update/keys.sh
. "$HERE/update/keys.sh"

update_changed=0
if [ ! -d "$NEO_UPDATE_ROOT_DIR" ] || [ -L "$NEO_UPDATE_ROOT_DIR" ] ||
	[ "$(stat -c '%a %U:%G' "$NEO_UPDATE_ROOT_DIR")" != "755 root:root" ]; then
	[ ! -L "$NEO_UPDATE_ROOT_DIR" ] || die "$NEO_UPDATE_ROOT_DIR is a symbolic link; remove it and run the installer again"
	install -d -m 0755 -o root -g root "$NEO_UPDATE_ROOT_DIR"
	update_changed=1
fi
if [ -L "$NEO_UPDATE_ROOT_DIR/kept" ]; then
	die "$NEO_UPDATE_ROOT_DIR/kept is a symbolic link; remove it and run the installer again"
fi
if [ ! -d "$NEO_UPDATE_ROOT_DIR/kept" ] || [ "$(stat -c '%a %U:%G' "$NEO_UPDATE_ROOT_DIR/kept")" != "755 root:root" ]; then
	install -d -m 0755 -o root -g root "$NEO_UPDATE_ROOT_DIR/kept"
	update_changed=1
fi
install -d -m 0755 -o root -g root "${NEO_UPDATE_LIB_DIR%/*}" "$NEO_UPDATE_LIB_DIR"
for update_script in run.sh rollback.sh recover.sh cli.sh lib.sh keys.sh; do
	if ! cmp -s "$HERE/update/$update_script" "$NEO_UPDATE_LIB_DIR/$update_script" ||
		[ "$(stat -c '%a %U:%G' "$NEO_UPDATE_LIB_DIR/$update_script")" != "755 root:root" ]; then
		install -m 0755 -o root -g root "$HERE/update/$update_script" "$NEO_UPDATE_LIB_DIR/$update_script"
		update_changed=1
	fi
done

# The keys: the release's folder must be exactly its pinned list, then the host's folder is made equal to it.
update_check_shipped_keys "$HERE/update/keys" "$HERE/update/trusted-keys.txt" ||
	die "the release keys of this release do not match its list of trusted keys (install/update/trusted-keys.txt); nothing was installed"
update_sync_keys "$HERE/update/keys" "$NEO_UPDATE_LIB_DIR/keys" || die "the release keys could not be installed in $NEO_UPDATE_LIB_DIR/keys"
if [ "$UPDATE_KEYS_CHANGED" -eq 1 ]; then
	update_changed=1
	log "self-update: the release keys are $(update_list_keys "$NEO_UPDATE_LIB_DIR/keys" "$NEO_UPDATE_LIB_DIR/keys/nightly" | awk '{ printf "%s%s", sep, $1; sep = ", " }')"
fi

if ! cmp -s "$HERE/units/neo-update-recover.service" "$NEO_SYSTEMD_DIR/neo-update-recover.service"; then
	install -m 0644 -o root -g root "$HERE/units/neo-update-recover.service" "$NEO_SYSTEMD_DIR/neo-update-recover.service"
	systemctl daemon-reload
	update_changed=1
fi
systemctl enable --quiet neo-update-recover.service

if [ "$update_changed" -eq 1 ]; then
	# A helper that is running was started before /var/lib/neo-update was writable for it (the unit names it with a leading "-"
	# so that it starts without it) or before the keys changed: the next request must start a fresh one.
	systemctl stop neo-helper.service 2>/dev/null || true
	log "self-update: $NEO_UPDATE_ROOT_DIR and $NEO_UPDATE_LIB_DIR are in place"
else
	log "self-update: no change"
fi

# The hardware check (second box, phase 2): not part of the self-update, but installed here because this stage runs on every box
# (a panel and a worker) right before the helper's other fixed units are in place. neo-helper starts the ONE unit neo-hwcheck
# (ops hwcheck.start and smart.read); the unit runs the fixed script as root. The script and the unit are root-owned and neo cannot
# write them. /var/lib/neo-hwcheck (root 0755) holds the request that only the helper writes, the status and the report that the
# script writes, and, while a check runs, the folder of its test files (removed when it ends). The helper lists the folder in its
# ReadWritePaths with a leading "-", so this stage makes it before the helper runs and stops a running helper when anything changed.
NEO_HWCHECK_DIR="${NEO_HWCHECK_DIR:-/var/lib/neo-hwcheck}"
NEO_HWCHECK_SHARE="${NEO_HWCHECK_SHARE:-/usr/share/neo/hwcheck}"
hwcheck_changed=0
install -d -m 0755 -o root -g root "$NEO_HWCHECK_DIR" "$NEO_HWCHECK_SHARE"
if ! cmp -s "$HERE/hwcheck/run.sh" "$NEO_HWCHECK_SHARE/run.sh" ||
	[ "$(stat -c '%a %U:%G' "$NEO_HWCHECK_SHARE/run.sh")" != "755 root:root" ]; then
	install -m 0755 -o root -g root "$HERE/hwcheck/run.sh" "$NEO_HWCHECK_SHARE/run.sh"
	hwcheck_changed=1
fi
if ! cmp -s "$HERE/units/neo-hwcheck.service" "$NEO_SYSTEMD_DIR/neo-hwcheck.service"; then
	install -m 0644 -o root -g root "$HERE/units/neo-hwcheck.service" "$NEO_SYSTEMD_DIR/neo-hwcheck.service"
	hwcheck_changed=1
fi
# The unit that removes the test files of a check that a power cut or a crash cut off (the check's own ExecStopPost never ran): it
# runs at every boot, on the readable root, and touches only /var/lib/neo-hwcheck. Enabled, never started here (no restart of
# anything: this stage runs on a worker during its update).
if ! cmp -s "$HERE/units/neo-hwcheck-boot.service" "$NEO_SYSTEMD_DIR/neo-hwcheck-boot.service"; then
	install -m 0644 -o root -g root "$HERE/units/neo-hwcheck-boot.service" "$NEO_SYSTEMD_DIR/neo-hwcheck-boot.service"
	hwcheck_changed=1
fi
if [ "$hwcheck_changed" -eq 1 ]; then
	systemctl daemon-reload
	systemctl stop neo-helper.service 2>/dev/null || true
	log "installed the hardware check (unit neo-hwcheck, script in $NEO_HWCHECK_SHARE)"
else
	log "hardware check: no change"
fi
case "$(systemctl is-enabled -- neo-hwcheck-boot.service 2>/dev/null || true)" in
enabled | enabled-runtime) ;;
*) systemctl enable --quiet neo-hwcheck-boot.service ;;
esac
