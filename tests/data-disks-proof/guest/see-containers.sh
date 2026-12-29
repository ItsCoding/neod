#!/bin/bash
# What Docker has from its start on, for a power cut's case: each change of the list of an app's containers with the time, and Docker's own events.
#   see-containers.sh install PROJECT     writes and enables the unit that runs it at every start (output: its journal)
#   see-containers.sh resting PROJECT     the containers of the services `halt` and `task`, which do not run
set -uo pipefail
if [ "${1:-}" = install ]; then
	cat >/etc/systemd/system/proof-see.service <<UNIT
[Unit]
After=docker.service
Wants=docker.service
[Service]
ExecStart=/root/proof/see-containers.sh $2
[Install]
WantedBy=multi-user.target
UNIT
	systemctl daemon-reload
	systemctl enable -q proof-see.service
	exit 0
fi
if [ "${1:-}" = resting ]; then
	docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$2" | xargs -r docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.Id}} {{.State.StartedAt}}' | grep '^halt \|^task ' | sort
	exit 0
fi
until docker version >/dev/null 2>&1; do sleep 0.1; done
docker events --filter type=container --format '{{.Action}} {{.Actor.Attributes.name}} {{printf "%.12s" .Actor.ID}}' | grep --line-buffered -v '^exec_\|^health' | sed -u 's/^/event /' &
was=""
for _ in $(seq 6000); do
	now="$(docker ps -a --no-trunc --filter "label=com.docker.compose.project=$1" --format '{{.ID}} {{.State}}' 2>&1 | sort)"
	if [ "$now" != "$was" ]; then
		echo "list of $(grep -c . <<<"$now")"
		awk '{ print $1 }' <<<"$now" | while read -r id; do
			docker inspect "$id" --format '{{.Id}} {{.Name}} {{.State.Status}} dead={{.State.Dead}} exit={{.State.ExitCode}} err={{.State.Error}} created={{.Created}} started={{.State.StartedAt}} replace={{index .Config.Labels "com.docker.compose.replace"}} number={{index .Config.Labels "com.docker.compose.container-number"}} hash={{printf "%.12s" (index .Config.Labels "com.docker.compose.config-hash")}} volumes={{range .Mounts}}{{.Name}} {{end}}' 2>&1
		done
	fi
	# the containers as the cut left them, for the comparison after the settling
	[ -e /run/proof-first ] || { grep -q . <<<"$now" && /root/proof/see-containers.sh resting "$1" >/run/proof-first; }
	was="$now"
	sleep 0.2
done
