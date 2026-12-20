#!/bin/bash
# Fresh backups of both stacks and the VM (the conversion refuses records older than 24 hours; the provisioned image is older). Run in the guest as root, after login (neoapi).
set -uo pipefail
API=(/opt/neo/node/bin/node /root/harness/neoapi.mjs)
api() { "${API[@]}" "$@"; }
say() { printf '==> %s\n' "$*"; }
job() { # JSON of a mutation that returns a job id -> waits
	local id
	id="$(printf '%s' "$1" | grep -Eo '"jobId":"[^"]+"' | head -n 1 | cut -d'"' -f4)"
	[ -n "$id" ] || { echo "no job in: $1" >&2; return 1; }
	api job "$id" "${2:-900}" | cut -c1-400
}
api login 'an owner password for the dry runs' >/dev/null || { echo no-login; exit 1; }
say "Docker backups of both stacks"
for s in secretstack secretstack2; do
	job "$(api mutate backups.docker.runNow "{\"stack\":\"$s\",\"opId\":\"auto\"}")" 900
done

say "a VM backup of secretvm"
job "$(api mutate backups.machine.run '{"name":"secretvm","target":{"mount":"secretshare","folder":"neo-backups/vms"}}')" 1200
api query backups.docker.get | cut -c1-400
