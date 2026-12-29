#!/bin/bash
# On which copy of its data an app's database runs, and what is written there, for a move that is cut: a line for each database that starts, and one
# for each look at its rows.
#   see-rows.sh install PROJECT     writes, enables and starts the unit that runs it at every start of the system
#   start STARTED CONTAINER VOLUME
#   rows EPOCH VOLUME COUNT LAST-ID LAST-AT
set -uo pipefail
log=/run/proof-rows.log
if [ "${1:-}" = install ]; then
	cat >/etc/systemd/system/proof-rows.service <<UNIT
[Service]
ExecStart=/root/proof/see-rows.sh $2
Restart=always
RestartSec=1
[Install]
WantedBy=multi-user.target
UNIT
	systemctl daemon-reload
	systemctl enable -q --now proof-rows.service
	exit 0
fi
was=""
while :; do
	for id in $(docker ps -q --filter "label=com.docker.compose.project=$1" --filter label=com.docker.compose.service=db 2>/dev/null); do
		now="$(docker inspect "$id" --format '{{.State.StartedAt}} {{printf "%.12s" .Id}} {{range .Mounts}}{{.Name}}{{end}}' 2>/dev/null)" || continue
		grep -qxF "$now" <<<"$was" || { was+="$now"$'\n'; echo "start $now" >>"$log"; }
		rows="$(timeout 5 docker exec "$id" psql -U postgres -Atc "select count(*) || ' ' || max(id) || ' ' || extract(epoch from max(at)) from t" 2>/dev/null)" &&
			[ -n "$rows" ] && echo "rows $(date +%s.%N) ${now##* } $rows" >>"$log"
	done
	sleep 0.2
done
