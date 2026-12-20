# shellcheck shell=bash disable=SC2034
# Stage 89: with the state lock configured, every unit that needs the encrypted volume waits for the unlock: it gets the
# drop-in 50-neo-state.conf and is taken out of multi-user.target and wanted by neo-unlocked.target instead (stage 58 explains
# the rest). It runs after every stage that installs or enables a unit, because those enable their units again on each run.
# Then, and only then, neo-locked.target becomes the default target (review N2): a stage between 58 and 89 that dies must not leave
# a host whose next boot is locked while docker, libvirt and neo still start from the empty root.
# Without /etc/neo/state-lock.conf it does nothing.

if ! state_lock_configured; then
	return 0
fi
state_lock_wire_units
log "state lock: the units that need the volume wait for neo-unlocked.target"
# A unit that is not in units.list but wants one that is would start it (and the binds service) at every locked boot.
sl_stray="$(state_lock_stray_dependents || true)"
if [ -n "$sl_stray" ]; then
	warn "state lock: these units pull a unit that needs the volume in, so they start it while the host is locked; add them to install/state-lock/units.list:
$sl_stray"
fi
sl_pipefs="$(state_lock_pipefs_below_binds || true)"
if [ -n "$sl_pipefs" ]; then
	warn "state lock: $sl_pipefs"
fi

# ---- the default target: only when the owner can still get in after the next reboot, and nothing starts from the empty root ----
# With neo-locked.target as the default target the host boots without the state: ssh and the lock page are the only way in, and both
# need files on the readable root (state_lock_lockout_problems in lib.sh; verify.sh runs the same check). Until they pass, and while a
# stray unit would pull the volume's units in, the default target stays as it is, so the next reboot still comes up whole, and the
# installer stops with the list of what is missing. A host that already boots locked gets a warning instead: stopping the installer
# would not unlock anything.
sl_problems="$(state_lock_lockout_problems || true)"
if [ -n "$sl_stray" ]; then
	sl_problems="${sl_problems:+$sl_problems
}units outside units.list pull units that need the volume in:
$sl_stray"
fi
sl_pipefs="$(state_lock_pipefs_below_binds || true)"
if [ -n "$sl_pipefs" ]; then
	warn "state lock: $sl_pipefs"
fi
if [ "$(systemctl get-default)" != neo-locked.target ]; then
	if [ -n "$sl_problems" ]; then
		die "state lock: the default target was not changed to neo-locked.target, because the host could not be reached or would start from the empty root after a reboot:
$sl_problems
Fix that, then run the installer again."
	fi
	systemctl set-default neo-locked.target
elif [ -n "$sl_problems" ]; then
	warn "state lock: after the next reboot the host may not be reachable while it is locked:
$sl_problems"
fi
