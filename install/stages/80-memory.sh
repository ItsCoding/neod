# shellcheck shell=bash disable=SC2034
# Stage 80: the search index of Memory (docs/memory.md, "Searching"): neo-memory.socket and the process it starts,
# neo-memory.service, which runs as neo without a network. A worker does not run it.
#
# The socket is enabled whether the feature `memory` is on or off: it only listens. The process starts when neod connects,
# and neod connects only with the feature on, so switching it on needs nothing on the host.
#
# neo.service names no unit of it, and a unit that does not start is a warning, never the end of the run.

MEMORY_UNITS="neo-memory.socket neo-memory.service"

memory_index_stage() {
	local changed=0 unit dir

	# The unit binds both folders, so they must be there before it starts. neo owns the folder above: a link in their place
	# is not followed (root would hand what it points at to neo).
	for dir in "$NEO_STATE/memory-index" "$NEO_STATE/memory-model"; do
		if [ -L "$dir" ]; then
			warn "$dir is a link and is left alone: Memory's search does not start until it is a folder"
			continue
		fi
		install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$dir"
	done
	for unit in $MEMORY_UNITS; do
		if ! cmp -s "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"; then
			install -m 0644 -o root -g root "$HERE/units/$unit" "$NEO_SYSTEMD_DIR/$unit"
			changed=1
			log "installed $unit"
		fi
	done
	if [ "$changed" -eq 1 ]; then
		systemctl daemon-reload
	fi

	systemctl enable --quiet neo-memory.socket || warn "neo-memory.socket could not be enabled: it does not start at boot"
	# A process that runs now runs the release that was there before. Both stop in one go, so that no connection starts a new
	# one in between (a socket does not start while its service runs); the next request starts the process again.
	systemctl stop neo-memory.socket neo-memory.service 2>/dev/null || true
	systemctl reset-failed neo-memory.socket neo-memory.service 2>/dev/null || true
	systemctl start neo-memory.socket ||
		warn "neo-memory.socket did not start: Memory's search waits for it (systemctl status neo-memory.socket)"

	if [ "$changed" -eq 0 ]; then
		log "memory: no change"
	fi
}

memory_index_stage
