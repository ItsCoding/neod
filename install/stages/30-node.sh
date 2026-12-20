# shellcheck shell=bash disable=SC2034
# Stage 30: Node from the tarball in the release, only after its SHA-256 matches the one shipped next to it.
#
# Every Node version stays in /opt/neo/node-<version> (node-v26.15.0). The Node belongs to the release: each release folder has a
# link `node` to the folder it was installed with (stage 40), and /opt/neo/node is a fixed link to current/node. Switching `current`
# (stage 40 on an update, rollback.sh, an older rollback.sh, a manual `ln`) is therefore also the switch of the Node, in one atomic
# step. This stage only unpacks the Node and checks it: nothing that is running changes, so an update that stops before stage 40
# swaps the release leaves the old release on the old Node.
#
# A host installed before this layout has a plain folder at /opt/neo/node: it is renamed to node-<its version>, every kept release
# gets a link to it (they all ran on it), and /opt/neo/node becomes the fixed link. The release in use keeps running through it.

node_link="$NEO_OPT/node"
node_dir="$NEO_OPT/node-$NODE_VERSION"

if [ -d "$node_link" ] && [ ! -L "$node_link" ]; then
	legacy_version="$("$node_link/bin/node" --version)" || die "the Node in $node_link does not run"
	[[ "$legacy_version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the Node in $node_link reports '$legacy_version', not a version"
	legacy_dir="$NEO_OPT/node-$legacy_version"
	# An older installer run over this layout (a manual downgrade) leaves a plain folder next to the Node folder it replaced: when both
	# are the same version, the folder is the copy that is already kept.
	if [ -e "$legacy_dir" ] && [ "$("$legacy_dir/bin/node" --version 2>/dev/null || true)" != "$legacy_version" ]; then
		die "$legacy_dir exists next to a plain $node_link and is not Node $legacy_version; move one of them away"
	fi
	log "$node_link becomes node-$legacy_version, a link to the Node of the release in use takes its place"
	# The links of the releases come first: they dangle for a moment, nothing reads them yet. A run that is cut off after the rename
	# finds the releases linked and only needs the last step (below).
	for release_dir in "$NEO_OPT"/releases/*/; do
		[ -d "$release_dir" ] || continue
		[ -L "${release_dir%/}/node" ] || neo_link_release_node "${release_dir%/}" "node-$legacy_version"
	done
	if [ -e "$legacy_dir" ]; then rm -rf "$node_link"; else mv "$node_link" "$legacy_dir"; fi
fi
# The fixed link: absent after a cut-off migration, and until stage 40 on a new host (there is no `current` yet).
if [ ! -e "$node_link" ] && [ ! -L "$node_link" ] && [ -L "$NEO_OPT/current/node" ]; then
	log "$node_link is a link to current/node"
	ln -sfn current/node "$node_link.new"
	mv -T "$node_link.new" "$node_link"
fi

if [ -x "$node_dir/bin/node" ] && [ "$("$node_dir/bin/node" --version)" = "$NODE_VERSION" ]; then
	log "Node $NODE_VERSION is already unpacked"
else
	(cd "$RELEASE_SRC/node" && sha256sum --check --strict --quiet SHA256SUMS) \
		|| die "the bundled Node tarball does not match its SHA-256"
	log "installing Node $NODE_VERSION"
	rm -rf "$node_dir.new"
	mkdir "$node_dir.new"
	tar -xf "$NODE_TARBALL" -C "$node_dir.new" --strip-components=1 --no-same-owner
	chmod -R go-w "$node_dir.new"
	# Node 26 links libatomic.so.1 (Debian's libatomic1: priority optional, so not on every install; Node 24 did not need it). Without
	# it the binary does not start, and nothing has been switched yet: install it first, or stop here.
	node_ldd="$(ldd "$node_dir.new/bin/node" 2>/dev/null || true)"
	if [[ "$node_ldd" == *'libatomic.so.1 => not found'* ]]; then
		log "Node $NODE_VERSION needs libatomic1: installing it"
		DEBIAN_FRONTEND=noninteractive apt-get update -qq || warn "apt-get update failed; trying the install anyway"
		DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends libatomic1 \
			|| die "libatomic1 could not be installed, and Node $NODE_VERSION does not start without it. Nothing was switched: run 'apt-get install libatomic1' and install again."
	fi
	[ "$("$node_dir.new/bin/node" --version)" = "$NODE_VERSION" ] || die "the extracted Node does not report $NODE_VERSION"
	# A folder of that name that was there (it did not report the version) goes only now, with the replacement ready
	rm -rf "$node_dir"
	mv -T "$node_dir.new" "$node_dir"
fi
