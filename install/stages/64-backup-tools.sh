# shellcheck shell=bash disable=SC2034
# Stage 64: backup tools (Backups > Other servers). Makes sure rsync is there: neo copies the folders, volumes and dumps of another
# server into its own mirror with rsync over ssh, and then takes the restic snapshot from the mirror. rsync (and ssh, which Debian
# ships) are needed on THIS machine only; on the other server neo needs rsync too (and sudo, if it logs in as a user that is not
# root), and the sheet that adds the server says so.
# rsync must be 3.4.0 or newer (the release that fixed the 2024 rsync receiver flaws, CVE-2024-12084 and the ones with it): the app
# refuses to run a server backup with an older one. Debian 13 ships 3.4.1. A host with an older rsync gets a warning here, not a
# failed install.
# rsync is an OPTIONAL part: when it cannot be installed (no network, a mirror that is down) this stage logs it and goes on, and
# the Backups app shows "rsync is missing on this host" for the server items instead of failing the install.
# Nothing here connects anywhere: neo's ssh key and the servers' host keys are made and stored by the app, never by the installer.

backup_tools_changed=0
if ! command -v rsync >/dev/null 2>&1; then
	log "installing rsync (optional: Backups > Other servers needs it to copy from another server)"
	DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
	if DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends rsync >/dev/null 2>&1; then
		backup_tools_changed=1
	else
		log "backup tools: rsync could not be installed; Backups > Other servers will say it is missing until it is (apt-get install rsync)"
	fi
fi

if command -v rsync >/dev/null 2>&1; then
	rsync_version="$(rsync --version 2>/dev/null | sed -n '1s/^rsync  *version  *\([0-9][0-9.]*\).*/\1/p')"
	case "$rsync_version" in
		3.[4-9].* | 3.[1-9][0-9].* | [4-9].* | [1-9][0-9].*) ;;
		*) log "backup tools: rsync ${rsync_version:-of an unknown version} is older than 3.4.0; Backups > Other servers will refuse to run until it is updated (apt-get install --only-upgrade rsync)" ;;
	esac
fi

if [ "$backup_tools_changed" -eq 0 ]; then
	log "backup tools: no change"
fi
