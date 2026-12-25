#!/bin/bash
# Waits until neod answers /healthz (at most 5 minutes). After a boot, and after the unlock of an encrypted host, the services start late; `move.sh finish` runs
# verify.sh and refuses while /healthz does not answer, which is right, so the scenarios let neod come up before they ask for finish. Prints CHECK INFO.
set -u
t0="$(date +%s)"
until [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8080/healthz 2>/dev/null)" = 200 ] || [ $(($(date +%s) - t0)) -ge 300 ]; do sleep 5; done
echo "CHECK INFO wait-neod /healthz answers (or not) after $(($(date +%s) - t0)) s: $(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8080/healthz 2>/dev/null)"
