#!/usr/bin/env bash
# CI only: run once on a GitHub-hosted runner BEFORE up.sh. Switches the runner's Docker to the cgroupfs cgroup driver.
#
# The dev target is a container that runs systemd and neod inside it. neod names a process by the cgroup path of
# /proc/<pid>/cgroup (apps/server/src/helper/proc.ts, scopeOf). With the cgroupfs driver of Docker Desktop the target's
# processes sit at /docker/<outer id>/system.slice/neo.service, which scopeOf reads as the unit it is. A runner's Docker uses
# the systemd driver: /system.slice/docker-<outer id>.scope/system.slice/neo.service, and then every process of the target is
# a "container" with the outer id (tests/integration-real/processes.test.ts failed two cases). The cgroupfs driver gives the
# runner the same paths as a developer's machine. Restarts Docker, so nothing may be running in it yet.
# Usage: ci-runner-docker.sh
set -euo pipefail

if [ "${CI:-}" != true ] || [ "$(uname -s)" != Linux ]; then
	echo "ci-runner-docker.sh changes the Docker of the machine it runs on; it only runs on a CI runner (CI=true)." >&2
	exit 1
fi

config=/etc/docker/daemon.json
if [ -s "$config" ]; then
	sudo jq '. + {"exec-opts": ((.["exec-opts"] // []) | map(select(startswith("native.cgroupdriver=") | not)) + ["native.cgroupdriver=cgroupfs"])}' "$config" | sudo tee "$config.new" >/dev/null
else
	printf '%s\n' '{"exec-opts": ["native.cgroupdriver=cgroupfs"]}' | sudo tee "$config.new" >/dev/null
fi
sudo mv -f "$config.new" "$config"
sudo systemctl restart docker
docker info --format 'Docker {{.ServerVersion}}: cgroup driver {{.CgroupDriver}}, cgroup version {{.CgroupVersion}}'
