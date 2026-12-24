# shellcheck shell=bash disable=SC2034
# Stage 80: the search index of Memory (docs/memory.md, "Searching"): neo-memory.socket and the process it starts,
# neo-memory.service, which runs as neo without a network. A worker does not run it.
#
# With the feature `memory` on, the socket is enabled and listens. With it off, the socket is disabled and nothing of it runs;
# the units and the two folders stay, so that switching Memory on later needs one `systemctl enable --now neo-memory.socket`.
# Behind the state lock the units go instead: stage 89 wires every installed unit of units.list to the unlock target, which
# would start a disabled socket. An index and a model made before always stay (neod's data: `uninstall.sh --purge-data`).
#
# neo.service names no unit of it, and a unit that does not start is a warning, never the end of the run.

MEMORY_UNITS="neo-memory.socket neo-memory.service"

memory_units_remove() {
	local unit found=0
	for unit in $MEMORY_UNITS; do
		[ ! -e "$NEO_SYSTEMD_DIR/$unit" ] || found=1
	done
	if [ "$found" -eq 0 ]; then
		return 0
	fi
	log "memory: removing neo-memory (the index and the model stay)"
	systemctl disable --now neo-memory.socket 2>/dev/null || true
	systemctl stop neo-memory.service 2>/dev/null || true
	for unit in $MEMORY_UNITS; do
		rm -f "$NEO_SYSTEMD_DIR/$unit" "$NEO_SYSTEMD_DIR/$unit.d/50-neo-state.conf" \
			"$NEO_SYSTEMD_DIR/neo-unlocked.target.wants/$unit"
		rmdir "$NEO_SYSTEMD_DIR/$unit.d" 2>/dev/null || true
	done
	systemctl daemon-reload
}

memory_index_stage() {
	local changed=0 on=0 unit dir

	if neo_feature_on memory; then on=1; fi
	# The unit binds both folders, so they must be there before it starts. neo owns the folder above: a link in their place
	# is not followed (root would hand what it points at to neo).
	for dir in "$NEO_STATE/memory-index" "$NEO_STATE/memory-model"; do
		if [ -L "$dir" ]; then
			warn "$dir is a link and is left alone: Memory's search does not start until it is a folder"
			continue
		fi
		install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$dir"
	done
	if [ "$on" -eq 0 ] && state_lock_configured; then
		memory_units_remove
		log "memory: the feature is off"
		return 0
	fi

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

	if [ "$on" -eq 0 ]; then
		systemctl disable --now neo-memory.socket 2>/dev/null || true
		systemctl stop neo-memory.service 2>/dev/null || true
		log "memory: the feature is off, neo-memory.socket is disabled"
		return 0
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
