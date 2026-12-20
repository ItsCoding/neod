#!/bin/bash
# Items 47, 50, 63, 70, 74, 104, 112 (as far as they can be run here): a VM backup of secretvm through restic, a neo restart WHILE it runs (the job unit and its
# container are left alone and the backup finishes), then a verify. Run unlocked. Prints CHECK lines.
set -u
API="/opt/neo/node/bin/node /root/harness/neoapi.mjs"
alive() { for _ in $(seq 1 90); do curl -sf http://127.0.0.1:8080/healthz >/dev/null && return 0; sleep 3; done; return 1; }
$API login 'an owner password for the dry runs' >/dev/null || { fail 47 "cannot sign in to neo"; exit 1; }
before="$($API query backups.list '{}' | grep -o '"id":"[^"]*"' | wc -l)"
info 47 "VM backup rows before: $before"
out="$($API mutate backups.machine.run '{"name":"secretvm","target":{"mount":"secretshare","folder":"neo-backups/vms"}}')"
echo "$out" | head -c 300
job="$(printf '%s' "$out" | grep -Eo '"jobId":"[^"]+"' | head -1 | cut -d'"' -f4)"
bid="$(printf '%s' "$out" | grep -Eo '"backupId":"[^"]+"' | head -1 | cut -d'"' -f4)"
[ -n "$job" ] || { fail 47 "no job started: $out"; exit 1; }
# wait for the job unit and for its restic container
units=""
cont=""
for _ in $(seq 1 120); do
	units="$(systemctl list-units --no-legend --plain 'neo-job-*' 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
	cont="$(docker ps --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
	[ -n "$units" ] && [ -n "$cont" ] && break
	sleep 2
done
info 112 "while running: units=[$units] containers=[$cont]"
if [ -n "$cont" ]; then
	c1="$(echo "$cont" | awk '{ print $1 }')"
	info 104 "container labels: $(docker inspect -f '{{json .Config.Labels}}' "$c1" | grep -o '"dev.neo[^,}]*' | tr '\n' ' ')"
	systemctl restart --no-block neo; sleep 2
	# right after the restart: the job's unit and its container must still be running (neo takes about 30 s under TCG to listen again)
	still="$(docker ps --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
	units2="$(systemctl list-units --no-legend --plain 'neo-job-*' 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
	case "$still" in
	*"$c1"*) pass 112 "neo was restarted while the VM backup ran: its restic container is left alone ($c1), job units [$units2]" ;;
	*) fail 112 "the restic container $c1 is gone right after the restart: [$still] units [$units2]" ;;
	esac
else
	info 112 "the restic container was not seen while the job ran (the job was too fast for the poll)"
fi
alive || fail 47 "neo does not listen again after the restart"
for _ in $(seq 1 200); do
	units="$(systemctl list-units --no-legend --plain 'neo-job-*' 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
	[ -z "$units" ] && break
	sleep 5
done
sleep 10
$API login 'an owner password for the dry runs' >/dev/null
view="$($API query backups.get "{\"id\":\"$bid\"}" | head -c 600)"
echo "$view"
case "$view" in *'"state":"succeeded"'*) pass 47 "the VM backup finished (state succeeded) after the neo restart" ;; *) fail 47 "the VM backup row after the restart: $view" ;; esac
left="$(docker ps -a --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
if [ -z "$left" ]; then pass 74 "no restic container is left after the job"; else fail 74 "restic containers left: $left"; fi
v="$($API mutate backups.verify "{\"id\":\"$bid\"}")"
vj="$(printf '%s' "$v" | grep -Eo '"jobId":"[^"]+"' | head -1 | cut -d'"' -f4)"
vr="$($API job "$vj" 900 | head -c 400)"
echo "$vr"
case "$vr" in *succeeded*) pass 47 "the verify job of the new backup succeeded" ;; *) fail 47 "verify: $vr" ;; esac
