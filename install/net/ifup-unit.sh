# shellcheck shell=bash
# Sourced by apply.sh and rollback.sh. Brings an interface up as its own unit, neo-net-ifup, which stays active after ifup
# returns. A DHCP client that ifup starts then belongs to that unit, not to the caller: the caller's unit (neo-net-apply,
# neo-net-rollback) is stopped when its script ends, and systemd kills whatever is left in it. A client killed that way
# never renews its lease, and the address goes when the lease runs out (an outage as long as the lease).
#
# Not used: networking.service (its ifup -a fails as a whole when one unrelated interface fails, which would take a
# running client down with it), and ifup@IFACE.service (it binds to the device, which does not exist before ifup runs,
# and it runs ifup for hotplug interfaces only).
#
# ifup_unit IFACE: runs `ifup IFACE` and returns its status (systemd-run waits for the oneshot job). The previous
# neo-net-ifup unit is stopped first, which also stops its client. Callers redirect fd 9 when they hold the lock.
#
# The unit stays loaded after a successful ifup until the next reboot, so a manual recovery must stop and reset it first
# (the runbook says so). RemainAfterExit=yes is what keeps the client alive: without it the unit goes inactive when ifup
# exits and systemd kills the client. TimeoutStartSec bounds a hung ifup: it must end, and the call fail, instead of holding
# apply.sh (whose own timer, net_apply_budget in stage 70, then rolls back) or the rollback itself.
ifup_unit() {
	systemctl stop neo-net-ifup.service 2>/dev/null || true
	systemctl reset-failed neo-net-ifup.service 2>/dev/null || true
	systemd-run --quiet --unit=neo-net-ifup --property=Type=oneshot --property=RemainAfterExit=yes \
		--property=TimeoutStartSec=60 /usr/sbin/ifup "$1"
}
