#!/usr/bin/env bash
# unlock-ssh.sh [LOGIN=root] [WORD=unlock] [PW_FILE=$QC/ssh/m5-disk-password] [PORT=2224]: runs unlock-ssh.exp (see there). Exit status = ssh's.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib.sh
# shellcheck source-path=SCRIPTDIR/..
. "$HERE/../lib.sh"
exec expect -f "$HERE/unlock-ssh.exp" "${4:-2224}" "${1:-root}" "${2:-unlock}" "${3:-$M5_PW_FILE}" "$SSH_KEY" "${M5_TIMEOUT:-180}"
