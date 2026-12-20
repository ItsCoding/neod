#!/bin/bash
# Item 112 (and 74, 104) with a job that is long enough under TCG: 600 MB of random data in a volume of secretstack2, a Docker volume backup of that stack,
# and `systemctl restart --no-block neo` as soon as its restic container exists. The container and the job unit must still run right after, and the backup finish.
# Run unlocked. Prints CHECK lines.
set -u
API="/opt/neo/node/bin/node /root/harness/neoapi.mjs"
alive() { for _ in $(seq 1 90); do curl -sf http://127.0.0.1:8080/healthz >/dev/null && return 0; sleep 3; done; return 1; }
docker run --rm -v secretstack2_bulk:/d busybox:1.37 sh -c 'dd if=/dev/urandom of=/d/big bs=1M count=600 2>&1 | tail -1'
$API login 'an owner password for the dry runs' >/dev/null || { fail 112 "cannot sign in to neo"; exit 1; }
out="$($API mutate backups.docker.runNow '{"stack":"secretstack2","opId":"auto"}')"
echo "$out" | head -c 300
job="$(printf '%s' "$out" | grep -Eo '"jobId":"[^"]+"' | head -1 | cut -d'"' -f4)"
[ -n "$job" ] || { fail 112 "no job started: $out"; exit 1; }
cont=""
units=""
for _ in $(seq 1 300); do
	units="$(systemctl list-units --no-legend --plain 'neo-job-*' 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
	cont="$(docker ps --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
	[ -n "$units" ] && [ -n "$cont" ] && break
	sleep 1
done
info 112 "while running: units=[$units] containers=[$cont]"
[ -n "$cont" ] || { fail 112 "no restic container was seen"; exit 1; }
c1="$(echo "$cont" | awk '{ print $1 }')"
systemctl restart --no-block neo
sleep 3
still="$(docker ps --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
units2="$(systemctl list-units --no-legend --plain 'neo-job-*' 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
case "$still" in
*"$c1"*) pass 112 "neo was restarted while a Docker volume backup ran: its restic container is left alone ($c1), job units [$units2]" ;;
*) fail 112 "the restic container $c1 is gone right after the restart: [$still] units [$units2]" ;;
esac
alive || fail 112 "neo does not listen again after the restart"
for _ in $(seq 1 300); do
	units="$(systemctl list-units --no-legend --plain 'neo-job-*' 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
	[ -z "$units" ] && break
	sleep 3
done
sleep 5
$API login 'an owner password for the dry runs' >/dev/null
view="$($API query jobs.get "{\"id\":\"$job\"}" | head -c 500)"
echo "$view"
case "$view" in *'"state":"succeeded"'*) pass 112 "the Docker volume backup job finished (succeeded) after the restart" ;; *) fail 112 "the job after the restart: $view" ;; esac
left="$(docker ps -a --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
if [ -z "$left" ]; then pass 74 "no restic container is left after the Docker volume backup"; else fail 74 "restic containers left: $left"; fi
