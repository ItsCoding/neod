#!/bin/bash
# Runs stage 71 (Trivy) alone, the way install.sh runs it, on the dev target: `stage71.sh <install dir of the release>`.
# It makes the neo account when the host has none (the stage hands the scanner's folders to it).
set -euo pipefail
HERE="$1"
# shellcheck disable=SC1091
. "$HERE/lib.sh"
getent passwd neo >/dev/null || useradd --system --home-dir /var/lib/neo --shell /usr/sbin/nologin --create-home neo
chmod 0750 /var/lib/neo
# shellcheck disable=SC1091
. "$HERE/stages/71-trivy.sh"
