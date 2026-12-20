#!/usr/bin/env bash
# ssh/scp to the harness VM on localhost only.
#   vmssh.sh NAME COMMAND...              runs the command as the login user
#   vmssh.sh NAME --script FILE [ARGS]    runs a local script file in the guest (as root through sudo) with ARGS, guest/checklib.sh in front of it
#   vmssh.sh NAME --put LOCAL REMOTE      copies a file or folder in
#   vmssh.sh NAME --get REMOTE LOCAL      copies a file or folder out
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
name="${1:?usage: vmssh.sh NAME ...}"
shift
case "${1:-}" in
--script)
	f="${2:?}"
	shift 2
	cat "$HERE/guest/checklib.sh" "$f" | vm_ssh "$name" sudo bash -s -- "$@"
	;;
--put) vm_scp_to "$name" "$2" "$3" ;;
--get) vm_scp_from "$name" "$2" "$3" ;;
*) vm_ssh "$name" "$@" ;;
esac
