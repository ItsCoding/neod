# shellcheck shell=bash disable=SC2034
# Stage 40: this release under /opt/neo/releases/<version>, the `current` symlink, and the neo admin command.
# An upgrade is a new release directory plus an atomic swap of the symlink. The running service is stopped BEFORE the swap,
# so no old server ever runs on a schema the new release migrates (the new server migrates when it starts in stage 90).
# The last 3 releases stay (the one `current` points to is never removed).
# With the service stopped and before the swap, the database (neo.db and its -wal and -shm files) is copied to
# /var/lib/neo/backup-pre-upgrade/<UTC time>-<old version>/ (0700, files 0600, owned by neo); the last 3 copies stay.
#
# Each release folder has a link `node` to the Node (stage 30, /opt/neo/node-<version>) it was installed with, and /opt/neo/node is a
# fixed link to current/node: the swap of `current` is the switch of the Node. The Node folders no kept release links to are
# removed with the old releases.
#
# Rollback: systemctl stop neo.service; ln -sfn releases/<old version> /opt/neo/current.new; mv -T /opt/neo/current.new
# /opt/neo/current; systemctl start neo.service (the Node follows `current`). Migrations only go forward: if the newer release
# migrated the database, put the files of that backup back as well. See install/README.md.

KEEP_RELEASES=3
KEEP_DB_BACKUPS=3

# Copies the database of the release being replaced. The service is stopped, so a plain copy of the three files is
# consistent (sqlite3 would open the database as root and could leave root-owned -wal and -shm files behind).
backup_database() {
	local from="$1" db="$NEO_STATE/neo.db" root="$NEO_STATE/backup-pre-upgrade" dir file
	local -a old
	[ -f "$db" ] || return 0
	dir="$root/$(date -u +%Y%m%dT%H%M%SZ)-$from"
	install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$root"
	# A copy is made under a name that is not counted and renamed when it is complete, so a failed one never counts
	# toward the copies that are kept (and a leftover of an earlier failed run is thrown away first).
	rm -rf "$root"/*.partial
	install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$dir.partial"
	for file in "$db" "$db-wal" "$db-shm"; do
		[ -f "$file" ] || continue
		install -m 0600 -o "$NEO_USER" -g "$NEO_USER" "$file" "$dir.partial/${file##*/}" || {
			rm -rf "$dir.partial"
			die "the database could not be copied to $root (disk full?). Nothing was changed: neo.service is stopped, and 'systemctl start neo.service' starts the old release again."
		}
	done
	rm -rf "$dir"
	mv -T "$dir.partial" "$dir"
	log "database copied to $dir"
	mapfile -t old < <(find "$root" -mindepth 1 -maxdepth 1 -type d ! -name '*.partial' -printf '%f\n' | sort -r | tail -n +$((KEEP_DB_BACKUPS + 1)))
	for file in "${old[@]}"; do
		rm -rf "${root:?}/$file"
	done
}

release="$NEO_OPT/releases/$VERSION"
# A folder of this version is the release only if it holds the files this installer came with. A signed update must never end up
# running an older or other build of the same version (a hand-installed one, a re-signed one): such a folder is replaced, and when
# it is the release that runs, the installer stops (the running code is not swapped underneath neod; the next version number is).
if [ -d "$release" ] && ! neo_release_matches "$release" "$RELEASE_SRC"; then
	if [ "$(readlink "$NEO_OPT/current" || true)" = "releases/$VERSION" ]; then
		die "release $VERSION is installed and running with other content than this release ($release); nothing was changed. Install a release with a new version number"
	fi
	log "release $VERSION is installed with other content than this release: replacing it"
	rm -rf "$release"
fi
if [ -d "$release" ]; then
	log "release $VERSION is already installed"
	# a release that has no Node link (stage 30 gives the ones of an earlier layout theirs): this tarball's is the one it was built with
	[ -L "$release/node" ] || neo_link_release_node "$release" "node-$NODE_VERSION"
else
	log "installing release $VERSION"
	staging="$NEO_OPT/releases/.$VERSION.new"
	rm -rf "$staging"
	mkdir "$staging"
	cp -a --no-preserve=ownership "$RELEASE_SRC/VERSION" "$RELEASE_SRC/app" "$RELEASE_SRC/web" "$staging/"
	chown -R root:root "$staging"
	chmod -R go-w,a+rX "$staging"
	# the Node it runs on, made last: chown and chmod do not follow links, and the folder is complete when it appears
	neo_link_release_node "$staging" "node-$NODE_VERSION"
	mv "$staging" "$release"
fi

if [ "$(readlink "$NEO_OPT/current" || true)" != "releases/$VERSION" ]; then
	# Stopped whenever the unit exists, not only when it is active: a server in a restart loop would otherwise start
	# again during the copy and the swap (stop also cancels a pending restart, and is harmless on a stopped unit).
	if [ -e "$NEO_UNIT" ]; then
		log "stopping neo.service before switching to release $VERSION"
		systemctl stop neo.service
	fi
	# An upgrade (a release is active now): keep the database as the old release left it.
	previous="$(readlink "$NEO_OPT/current" || true)"
	if [ -n "$previous" ]; then
		backup_database "${previous#releases/}"
	fi
	ln -sfn "releases/$VERSION" "$NEO_OPT/current.new"
	mv -T "$NEO_OPT/current.new" "$NEO_OPT/current"
	# The newest modification time marks the release that was activated last; the pruning below keeps the newest ones.
	touch "$release"
	NEO_RESTART=1
fi

# The fixed link to the Node of `current` (stage 30 made it on a host that had the plain folder; a new host gets it here).
if [ "$(readlink "$NEO_OPT/node" || true)" != "current/node" ]; then
	ln -sfn current/node "$NEO_OPT/node.new"
	mv -T "$NEO_OPT/node.new" "$NEO_OPT/node"
fi

# Prune: keep the newest KEEP_RELEASES, never the release `current` points to.
active="$NEO_OPT/$(readlink "$NEO_OPT/current")"
mapfile -t stale < <(
	for dir in "$NEO_OPT"/releases/*/; do
		printf '%s\t%s\n' "$(stat -c '%.9Y' "$dir")" "${dir%/}"
	done | sort -rn | tail -n +$((KEEP_RELEASES + 1)) | cut -f2
)
for dir in "${stale[@]}"; do
	[ "$dir" != "$active" ] || continue
	log "removing old release ${dir##*/}"
	rm -rf "$dir"
done

# Prune the Node folders (stage 30) the same way: the ones the kept releases link to stay.
neo_prune_nodes

install -m 0755 -o root -g root "$HERE/bin/neo" "$NEO_BIN"
# The uninstaller runs from here after the install directory is gone; it sources lib.sh, so both are kept.
install -m 0644 -o root -g root "$HERE/lib.sh" "$NEO_OPT/lib.sh"
install -m 0755 -o root -g root "$HERE/uninstall.sh" "$NEO_OPT/uninstall.sh"
