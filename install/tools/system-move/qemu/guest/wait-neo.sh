#!/bin/bash
# Waits (in the guest) until neod answers on :8080 (under TCG its first start can run into the 10 s plugin timeout and systemd restarts it).
#   wait-neo.sh [SECONDS]
t=0
until curl -fsS -m 5 http://127.0.0.1:8080/trpc/auth.status >/dev/null 2>&1; do
	[ "$t" -lt "${1:-900}" ] || { echo "NEO-TIMEOUT"; systemctl is-active neo.service; exit 1; }
	sleep 10
	t=$((t + 10))
done
echo "NEO-UP after $t s"
