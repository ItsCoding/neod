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
	# the neod command for the owner's computers, handed out by the server (apps/server/src/memory/cli.ts)
	[ ! -d "$RELEASE_SRC/cli" ] || cp -a --no-preserve=ownership "$RELEASE_SRC/cli" "$staging/"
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

# ---- the packed copy of each installed release (second box) ----
# /opt/neo/packages/neo-<version>-linux-<arch>.tar.gz and its .sha256 (root's, 0644 so neo can read them): box 1 sends this file to box 2
# at adoption and at every update. An install by hand leaves no archive behind, so the tree this run installs from is packed here
# (same layout as the release tarball: one folder, neo/), or the archive is copied when --release-archive names it. One package per kept
# release. Never fatal: a host that cannot keep a package (disk) still has its release, and says so.
NEO_PACKAGE_MIN_FREE_KIB=2097152

package_name() {
	local arch
	case "$(uname -m)" in aarch64) arch=arm64 ;; *) arch=amd64 ;; esac
	printf 'neo-%s-linux-%s.tar.gz' "$VERSION" "$arch"
}

# True when the package of $VERSION is there and its .sha256 matches the file.
package_intact() {
	local file="$NEO_PACKAGES_DIR/$1" want have
	[ -f "$file" ] && [ ! -L "$file" ] && [ -f "$file.sha256" ] || return 1
	want="$(awk 'NR == 1 { print $1 }' "$file.sha256")"
	have="$(sha256sum "$file" | awk '{ print $1 }')"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] && [ "$want" = "$have" ]
}

pack_release() {
	local name file free_kib need_kib
	name="$(package_name)"
	file="$NEO_PACKAGES_DIR/$name"
	install -d -m 0755 -o root -g root "$NEO_PACKAGES_DIR"
	if package_intact "$name"; then
		log "the packed copy of release $VERSION is in place"
		return 0
	fi
	# The package is about as large as the tree it holds; with less than 2 GiB left afterwards it is not made.
	free_kib="$(df -Pk "$NEO_PACKAGES_DIR" | awk 'NR == 2 { print $4 }')"
	need_kib="$(du -sk "$RELEASE_SRC" | awk '{ print $1 }')"
	if [ "$((free_kib - need_kib))" -lt "$NEO_PACKAGE_MIN_FREE_KIB" ]; then
		warn "not enough free space for the packed copy of release $VERSION (needs room for $((need_kib / 1024)) MiB and 2 GiB left on $NEO_PACKAGES_DIR); a second box cannot be set up from this host until it is made (run the installer again)"
		return 0
	fi
	rm -f "$file.partial" "$file.sha256.partial"
	if [ -n "${RELEASE_ARCHIVE:-}" ] && [ "${RELEASE_ARCHIVE##*/}" = "$name" ]; then
		install -m 0644 -o root -g root "$RELEASE_ARCHIVE" "$file.partial" || return 1
	else
		[ -z "${RELEASE_ARCHIVE:-}" ] || warn "--release-archive is not named $name: packing the release tree instead"
		# The layout of install/release/build.sh (a top folder neo/), the same metadata flags, so the same tree gives the same package.
		tar -C "$RELEASE_SRC" --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 --transform 's,^\.,neo,S' -cf - . | gzip -n -9 >"$file.partial" || {
			rm -f "$file.partial"
			return 1
		}
		chown root:root "$file.partial"
		chmod 0644 "$file.partial"
	fi
	(cd "$NEO_PACKAGES_DIR" && sha256sum "$name.partial" | sed "s/ [ *]$name.partial\$/  $name/") >"$file.sha256.partial" || return 1
	chown root:root "$file.sha256.partial"
	chmod 0644 "$file.sha256.partial"
	mv -f "$file.partial" "$file" || return 1
	mv -f "$file.sha256.partial" "$file.sha256" || return 1
	log "packed copy of release $VERSION: $file"
}

# One package per kept release: the packages of releases that were pruned above go too (and a package that never had a release).
prune_packages() {
	local file name version
	for file in "$NEO_PACKAGES_DIR"/neo-*-linux-*.tar.gz; do
		[ -e "$file" ] || continue
		name="${file##*/}"
		version="${name#neo-}"
		version="${version%-linux-*}"
		[ ! -d "$NEO_OPT/releases/$version" ] || continue
		log "removing the packed copy of release $version (the release is gone)"
		rm -f "$file" "$file.sha256"
	done
	rm -f "$NEO_PACKAGES_DIR"/*.partial
}

pack_release || warn "the packed copy of release $VERSION could not be made (see above); a second box cannot be set up from this host until it is (run the installer again)"
prune_packages

install -m 0755 -o root -g root "$HERE/bin/neo" "$NEO_BIN"
# The uninstaller runs from here after the install directory is gone; it sources lib.sh, so both are kept.
install -m 0644 -o root -g root "$HERE/lib.sh" "$NEO_OPT/lib.sh"
install -m 0755 -o root -g root "$HERE/uninstall.sh" "$NEO_OPT/uninstall.sh"
