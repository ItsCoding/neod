#!/bin/bash
# neo Drop's units under the state lock (E3c, items 152 and 153). Run as root over ssh with one argument:
#   drop-units.sh locked     the first locked boot: the three units are held back, nothing of Drop listens, no socket of Drop on the readable root
#   drop-units.sh unlocked   after the unlock: they started (the file process, the socket Caddy dials, the public service when asked), the way stage 74 and 90 start them
set -u
mode="${1:?locked or unlocked}"
UNITS="neo-drop-files.service neo-drop-public.service neo-drop-public.socket"
case "$mode" in
locked)
	for u in $UNITS; do
		st="$(systemctl is-active "$u" 2>/dev/null || true)"
		case "$st" in inactive | failed | unknown) pass 152 "$u is $st while locked" ;; *) fail 152 "$u is $st while locked" ;; esac
		# held out of multi-user.target and sockets.target, wanted by neo-unlocked.target, with the drop-in that makes a start fail while locked
		for t in multi-user.target sockets.target neo.service; do
			[ ! -e "/etc/systemd/system/$t.wants/$u" ] || fail 152 "$u is still linked into $t.wants"
		done
		[ -e "/etc/systemd/system/neo-unlocked.target.wants/$u" ] && pass 152 "$u is wanted by neo-unlocked.target" || fail 152 "$u is not wanted by neo-unlocked.target"
		[ -s "/etc/systemd/system/$u.d/50-neo-state.conf" ] && pass 152 "$u has the drop-in 50-neo-state.conf" || fail 152 "$u has no drop-in 50-neo-state.conf"
	done
	[ ! -S /run/neo-drop-public.sock ] && pass 152 "the socket Caddy dials does not exist while locked" || fail 152 "/run/neo-drop-public.sock exists while locked"
	[ ! -e /run/neo-drop/api.sock ] && pass 152 "neo's api.sock of Drop does not exist while locked" || fail 152 "/run/neo-drop/api.sock exists while locked"
	# nothing of Drop is on the readable root below the binds, and the folder that was always there is empty mount points only
	extra="$(find /drop -mindepth 1 -type f 2>/dev/null | head -3 | tr '\n' ' ')"
	expect_empty 152 "/drop (the mount points of the file process) holds no file on the readable root" "$extra"
	dropdata="$(find /var/lib/neo -maxdepth 1 -name 'drop*' 2>/dev/null | head -3 | tr '\n' ' ')"
	expect_empty 152 "the readable root has no /var/lib/neo/drop* (the Drop folders are in the volume)" "$dropdata"
	# a start by hand fails: the drop-in makes it depend on the binds, which are not there
	if systemctl start --no-block neo-drop-files.service >/dev/null 2>&1; then :; fi
	st="$(systemctl is-active neo-drop-files.service 2>/dev/null || true)"
	case "$st" in active | activating) fail 152 "a start by hand brought neo-drop-files.service to $st while locked" ;; *) pass 152 "a start by hand does not start neo-drop-files.service while locked ($st)" ;; esac
	listen="$(ss -H -ltnupx 2>/dev/null | awk '{ print $5 }' | grep -c 'neo-drop' || true)"
	expect_eq 152 "nothing listens on a neo-drop socket" 0 "${listen:-0}"
	# the failed start above leaves failed units behind (the binds and the mount that it asked for): clean, so that nothing after this script sees them
	systemctl reset-failed neo-drop-files.service neo-state-binds.service neo-state-mount.service >/dev/null 2>&1 || true
	;;
unlocked)
	for u in neo-drop-files.service neo-drop-public.socket; do
		t=0
		until [ "$(systemctl is-active "$u" 2>/dev/null)" = active ] || [ "$t" -ge 180 ]; do sleep 2; t=$((t + 2)); done
		expect_eq 153 "$u is active after the unlock" active "$(systemctl is-active "$u" 2>/dev/null)"
	done
	# the public service starts on a connection to the socket (and stage 90 / the update start it by name)
	systemctl start --no-block neo-drop-public.service >/dev/null 2>&1 || true
	t=0
	until [ "$(systemctl is-active neo-drop-public.service 2>/dev/null)" = active ] || [ "$t" -ge 120 ]; do sleep 2; t=$((t + 2)); done
	expect_eq 153 "neo-drop-public.service is active after the unlock" active "$(systemctl is-active neo-drop-public.service 2>/dev/null)"
	expect_eq 153 "the socket Caddy dials is 0600 neo-caddy:neo-caddy" "600 neo-caddy:neo-caddy" "$(stat -c '%a %U:%G' /run/neo-drop-public.sock 2>/dev/null)"
	expect_match 153 "neo made api.sock in /run/neo-drop (group neo-drop, 660)" '^660 neo:neo-drop$' "$(stat -c '%a %U:%G' /run/neo-drop/api.sock 2>/dev/null)"
	for u in neo-drop-files.service neo-drop-public.service neo-drop-public.socket; do
		[ -e "/etc/systemd/system/neo-unlocked.target.wants/$u" ] && pass 153 "$u is still wanted by neo-unlocked.target" || fail 153 "$u lost its link in neo-unlocked.target.wants"
	done
	failed="$(systemctl --failed --no-legend --plain 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
	expect_empty 153 "systemctl --failed is empty with Drop running" "$failed"
	;;
*)
	fail 152 "unknown mode $mode"
	;;
esac
