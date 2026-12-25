#!/bin/bash
# Waits (in the guest) until the detached install.sh is gone, prints the end of its log and says whether neo answers.
t=0
while pgrep -f 'install/install.sh' >/dev/null 2>&1; do
	[ "$t" -lt "${1:-3000}" ] || { echo "INSTALL-TIMEOUT"; tail -5 /var/tmp/install-neo.log; exit 1; }
	sleep 5
	t=$((t + 5))
done
tail -12 /var/tmp/install-neo.log
curl -fsS --max-time 10 http://127.0.0.1:8080/trpc/auth.status | head -c 200
echo
echo "INSTALL-DONE after $t s"
