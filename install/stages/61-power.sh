# shellcheck shell=bash disable=SC2034
# Stage 61: the power button (docs/superpowers/specs/2026-12-12-sign-in-per-network-design.md, 4).
#   neo-power.service  root, reads the button's input device: one press runs `neo device approve --button`, two presses
#                      within 2 s run `systemctl poweroff`. See install/units/neo-power.service for the sandbox. A host without a power button
#                      logs "no power button" and the service ends; that is not an error.
#   A VM (`systemd-detect-virt --vm`) gets neither the service nor the drop-in: its ACPI power button is how the hypervisor asks it to
#   shut down (`virsh shutdown`, libvirt-guests), so it stays logind's, and what an earlier run left is taken away.
#   neo-power.conf     a logind drop-in: logind ignores the power key, so only neo-power acts on it. Without this drop-in a single
#                      press would shut the host down at once.
# The service is enabled here and started here (after the release was swapped by stage 40, so it runs the new code); neo's own restart
# in stage 90 restarts it again (PartOf=neo.service). With the state lock configured and the host still locked it is not started: its
# database is on the encrypted volume, and stage 89 puts it behind the unlock like the other units.

if host_is_vm; then
	if power_button_remove; then
		log "power: this host is a VM, so the power key stays with the hypervisor: removed neo-power.service and the logind drop-in"
	else
		log "power: this host is a VM, so the power key stays with the hypervisor: no neo-power.service and no logind drop-in (new devices are approved with sudo neo device approve <code>, with the code the waiting page shows)"
	fi
	return 0
fi

power_changed=0
if ! cmp -s "$HERE/units/neo-power.service" "$NEO_SYSTEMD_DIR/neo-power.service"; then
	install -m 0644 -o root -g root "$HERE/units/neo-power.service" "$NEO_SYSTEMD_DIR/neo-power.service"
	power_changed=1
fi
if [ "$power_changed" -eq 1 ]; then
	systemctl daemon-reload
	log "installed neo-power.service"
fi

# The drop-in first (and logind told about it), then the service: the other way round a press between the two would do both.
if ! cmp -s "$HERE/power/neo-power.conf" "$NEO_POWER_LOGIND_DROPIN"; then
	install -d -m 0755 -o root -g root "${NEO_POWER_LOGIND_DROPIN%/*}"
	install -m 0644 -o root -g root "$HERE/power/neo-power.conf" "$NEO_POWER_LOGIND_DROPIN"
	# logind reads its configuration again on SIGHUP. A container without logind (the dev target) has none: not an error.
	systemctl kill -s HUP systemd-logind 2>/dev/null || true
	log "installed $NEO_POWER_LOGIND_DROPIN (logind ignores the power key)"
fi

systemctl enable --quiet neo-power.service
if state_lock_configured && ! systemctl is-active --quiet neo-unlocked.target; then
	log "power: the state lock is not open, neo-power.service starts after the unlock"
else
	# A running service has the code of the release before this one: restart it every time (it holds no state).
	systemctl restart --no-block neo-power.service
fi
