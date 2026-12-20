#!/bin/bash
# Phase 1, step 1 of the visit checklist: readable-root.sh prepare. The certificate is the harness's own (fake-cert.sh) because QEMU has no ACME.
set -uo pipefail
cd /home/user/neo
bash install/tools/state-lock/readable-root.sh prepare --wait-minutes 0 2>&1 | tail -15
echo "first run rc=${PIPESTATUS[0]}"
bash /home/user/harness/fake-cert.sh
bash install/tools/state-lock/readable-root.sh prepare --wait-minutes 1 2>&1 | tail -15
echo "second run rc=${PIPESTATUS[0]}"
