#!/bin/bash
# Items 50, 63 (job unit sandbox, no restic password in the unit, cmdline or job folder), 70 and 74 and 78 (cancel: nothing left, how long), 81 (job unit killed): two VM backups of secretvm through restic.
# Run on the converted, unlocked host. Prints CHECK lines.
set -u
API="/opt/neo/node/bin/node /root/harness/neoapi.mjs"
$API login 'an owner password for the dry runs' >/dev/null || { fail 50 "cannot sign in to neo"; exit 1; }
start_backup() {
	local out
	out="$($API mutate backups.machine.run '{"name":"secretvm","target":{"mount":"secretshare","folder":"neo-backups/vms"}}')"
	job="$(printf '%s' "$out" | grep -Eo '"jobId":"[^"]+"' | head -1 | cut -d'"' -f4)"
	bid="$(printf '%s' "$out" | grep -Eo '"backupId":"[^"]+"' | head -1 | cut -d'"' -f4)"
	unit=""
	cont=""
	for _ in $(seq 1 150); do
		unit="$(systemctl list-units --no-legend --plain 'neo-job-*' 2>/dev/null | awk '{ print $1 }' | head -1)"
		cont="$(docker ps --filter label=dev.neo.backup --format '{{.Names}}' | head -1)"
		[ -n "$unit" ] && [ -n "$cont" ] && break
		sleep 1
	done
}
# ---- backup 1: inspect, then cancel ----
start_backup
info 50 "job $job, unit [$unit], container [$cont]"
if [ -z "$unit" ]; then fail 50 "no job unit seen"; exit 1; fi
info 50 "InaccessiblePaths: $(systemctl show "$unit" -p InaccessiblePaths --value | cut -c1-300)"
env_line="$(systemctl show "$unit" -p Environment --value)"
printf '%s' "$env_line" | grep -qi 'password' && fail 50 "the unit's Environment mentions a password: $(printf '%s' "$env_line" | cut -c1-120)" || pass 50 "the unit's Environment has no password"
mp="$(systemctl show "$unit" -p MainPID --value)"
if [ "${mp:-0}" -gt 0 ]; then tr '\0' ' ' </proc/"$mp"/cmdline | grep -qi 'password' && fail 50 "the unit's command line mentions a password" || pass 50 "the unit's command line has no password: $(tr '\0' ' ' </proc/"$mp"/cmdline | cut -c1-160)"; fi
cmdl="$(docker inspect -f '{{.Path}} {{join .Args " "}}' "$cont" 2>/dev/null)"
printf '%s' "$cmdl" | grep -qi 'password' && info 50 "the container's args mention 'password' (option name): $(printf '%s' "$cmdl" | cut -c1-160)" || pass 50 "the container's args have no password"
cenv="$(docker inspect -f '{{join .Config.Env " "}}' "$cont" 2>/dev/null)"
printf '%s' "$cenv" | grep -Eqi 'RESTIC_PASSWORD=[^ ]' && fail 50 "the container's Env carries RESTIC_PASSWORD with a value" || pass 50 "the container's Env carries no RESTIC_PASSWORD value ($(printf '%s' "$cenv" | tr ' ' '\n' | grep -i restic | cut -c1-60 | tr '\n' ' '))"
jf="$(find /var/lib/neo -path '*job*' -name 'restic.password*' 2>/dev/null | head -3 | tr '\n' ' ')"
info 63 "restic.password files while the job runs: [${jf}]"
jlog="$(find /var/lib/neo -path '*job*' -name '*.log' 2>/dev/null | head -3)"
for f in $jlog; do grep -qi 'password' "$f" && info 50 "job log $f mentions the word password" ; done
# cancel and time it
t0=$(date +%s.%N)
$API mutate jobs.cancel "{\"id\":\"$job\"}" | head -c 200
gone=0
for _ in $(seq 1 120); do
	c="$(docker ps -a --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
	u="$(systemctl list-units --no-legend --plain 'neo-job-*' 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
	[ -z "$c" ] && [ -z "$u" ] && { gone=1; break; }
	sleep 1
done
t1=$(date +%s.%N)
if [ "$gone" = 1 ]; then pass 74 "after the cancel no restic container and no job unit is left"; else fail 74 "after the cancel: containers [$c] units [$u]"; fi
info 78 "cancel end to end: $(awk -v a="$t0" -v b="$t1" 'BEGIN { printf "%.1f", b - a }') s (container removed and unit gone)"
left="$(find /var/lib/neo -path '*job*' -name 'restic.password*' 2>/dev/null | head -3 | tr '\n' ' ')"
expect_empty 63 "no restic.password file left after the cancelled job" "$left"
rows="$($API query backups.get "{\"id\":\"$bid\"}" | head -c 300)"
info 70 "row of the cancelled backup: $rows"
# ---- backup 2: kill the job unit ----
start_backup
info 81 "second backup: job $job, unit [$unit], container [$cont]"
if [ -n "$unit" ]; then
	systemctl kill -s KILL "$unit"
	sleep 5
	info 81 "5 s after systemctl kill -s KILL: unit [$(systemctl list-units --no-legend --plain 'neo-job-*' | awk '{ print $1 }' | tr '\n' ' ')], container [$(docker ps --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')]"
	for _ in $(seq 1 120); do
		c="$(docker ps --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
		[ -z "$c" ] && break
		sleep 5
	done
	info 81 "the container after waiting: [$c]"
	systemctl restart neo
	for _ in $(seq 1 90); do curl -sf http://127.0.0.1:8080/healthz >/dev/null && break; sleep 3; done
	sleep 15
	c="$(docker ps -a --filter label=dev.neo.backup --format '{{.Names}}' | tr '\n' ' ')"
	expect_empty 81 "after the neo restart (the startup sweep) no restic container of an ended job is left" "$c"
	$API login 'an owner password for the dry runs' >/dev/null
	info 81 "row after the kill and the restart: $($API query backups.get "{\"id\":\"$bid\"}" | head -c 300)"
fi
