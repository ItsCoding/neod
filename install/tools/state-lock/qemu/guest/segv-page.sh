#!/bin/bash
# Item 20: the lock page is killed with SIGSEGV and systemd restarts it.
set -u
before="$(systemctl show neo-unlock-web -p MainPID --value)"
kill -SEGV "$before"
n=0
while [ "$n" -lt 60 ]; do
	sleep 2
	n=$((n + 1))
	after="$(systemctl show neo-unlock-web -p MainPID --value)"
	[ "$after" != "$before" ] && [ "$after" != 0 ] && systemctl is-active neo-unlock-web >/dev/null && break
done
expect_eq 20 "the lock page is active again after SIGSEGV" active "$(systemctl is-active neo-unlock-web)"
[ "$after" != "$before" ] && pass 20 "new main pid $after (was $before) after about $((n * 2)) s" || fail 20 "same pid"
sleep 5
code="$(curl -sk -o /dev/null -w '%{http_code}' https://10.0.2.15/status)"
expect_eq 20 "the page answers /status again" 200 "$code"
info 20 "restarts counted: $(systemctl show neo-unlock-web -p NRestarts --value)"
