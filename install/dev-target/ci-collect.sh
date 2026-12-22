#!/usr/bin/env bash
# CI only: after a failed real-host run, copies what helps to find out why into a folder that the workflow uploads:
# the Docker view of the runner and, for every dev-target container (label neo.dev-target=1), its container log, the failed
# systemd units and the last 60000 journal lines. Never fails (a missing container is just not in the folder).
# Usage: ci-collect.sh <folder>
set -uo pipefail

out="${1:?usage: ci-collect.sh <folder>}"
mkdir -p "$out"
docker ps -a >"$out/docker-ps.txt" 2>&1
docker system df >"$out/docker-df.txt" 2>&1
df -h >"$out/df.txt" 2>&1
for c in $(docker ps -a --filter label=neo.dev-target=1 --format '{{.Names}}'); do
	docker logs --tail 2000 "$c" >"$out/$c.container.log" 2>&1
	docker exec "$c" systemctl --failed --no-pager >"$out/$c.failed-units.txt" 2>&1
	docker exec "$c" journalctl -n 60000 --no-pager >"$out/$c.journal.txt" 2>&1
	# Owners of the runtime folders (a reinstall gives neo another uid) and the state of the units that depend on them.
	docker exec "$c" sh -c 'getent passwd neo; ls -lnA /run/neo-flows /run/neo-drop /run/neo-drop/files 2>&1; systemctl status neo-drop-files.service neo-flows-ct.socket --no-pager 2>&1' >"$out/$c.runtime-state.txt" 2>&1
done
exit 0
