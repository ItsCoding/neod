#!/usr/bin/env bash
# The lock page of the locked "NUC", over the forwarded port (https://127.0.0.1:8443 -> 10.0.2.15:443 in the guest). Self-signed certificate: -k.
#   lockpage.sh status [PORT]
#   lockpage.sh unlock SECRET [PORT]        POST /unlock with the same-origin header the browser sends; prints the HTTP status and the body
#   lockpage.sh get PATH [PORT]
set -u
cmd="${1:-status}"
case "$cmd" in
status)
	port="${2:-8443}"
	curl -sk --max-time 20 "https://127.0.0.1:$port/status"
	echo
	;;
get)
	port="${3:-8443}"
	curl -sk --max-time 20 -i "https://127.0.0.1:$port${2:-/}" | head -20
	;;
unlock)
	port="${3:-8443}"
	# the body is JSON-encoded here without an interpreter: backslash and double quote are escaped, nothing else is in the dry-run passwords
	secret="${2:?secret}"
	secret="${secret//\\/\\\\}"
	secret="${secret//\"/\\\"}"
	curl -sk --max-time 120 -w '\nHTTP %{http_code}\n' -X POST "https://127.0.0.1:$port/unlock" \
		-H 'content-type: application/json' -H "Origin: https://127.0.0.1:$port" \
		--data "{\"secret\":\"$secret\"}"
	;;
*)
	echo "usage: lockpage.sh status|unlock SECRET|get PATH"
	exit 2
	;;
esac
