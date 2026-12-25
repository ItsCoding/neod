#!/usr/bin/env bash
# The lock page of the unlock environment, from the Mac, through the forwarded port (https://127.0.0.1:8443 -> 10.0.2.15:443 in the guest). The certificate
# is the panel's own copy for the test name, so curl is told -k. The password reaches curl through a file (--data @FILE), never through argv.
#   unlock-page.sh status [PORT]
#   unlock-page.sh get [PATH] [PORT]                 the page (headers and the first lines: the preboot look)
#   unlock-page.sh unlock [PW_FILE] [PORT]           POST /unlock with {"password": ...}; prints the body and "HTTP <status>"
#   unlock-page.sh wrong [PORT]                      one wrong password (the harness's M5_WRONG), prints the body and "HTTP <status>"
# PW_FILE: a file holding the JSON body {"password":"..."}; default $QC/ssh/m5-unlock-body.json (made by scenarios.sh prepare-secrets).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib.sh
# shellcheck source-path=SCRIPTDIR/..
. "$HERE/../lib.sh"
cmd="${1:-status}"
case "$cmd" in
status) curl -sk --max-time 20 "https://127.0.0.1:${2:-8443}/status"; echo ;;
get) curl -sk --max-time 20 -i "https://127.0.0.1:${3:-8443}${2:-/}" | head -n "${M5_LINES:-40}" ;;
unlock)
	port="${3:-8443}"
	curl -sk --max-time 180 -w '\nHTTP %{http_code}\n' -X POST "https://127.0.0.1:$port/unlock" -H 'content-type: application/json' \
		-H "Origin: https://127.0.0.1:$port" --data-binary "@${2:-$QC/ssh/m5-unlock-body.json}"
	;;
wrong)
	port="${2:-8443}"
	curl -sk --max-time 180 -w '\nHTTP %{http_code}\n' -X POST "https://127.0.0.1:$port/unlock" -H 'content-type: application/json' \
		-H "Origin: https://127.0.0.1:$port" --data-binary "@$QC/ssh/m5-wrong-body.json"
	;;
*) echo "usage: unlock-page.sh status|get|unlock|wrong"; exit 2 ;;
esac
