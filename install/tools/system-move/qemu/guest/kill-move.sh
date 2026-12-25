#!/bin/bash
# G9: SIGKILL of a running move.sh with everything it started (the whole process group: bash, rsync, chroot, apt), as a killed session or a crash would do it,
# but with no chance for its EXIT trap to run. Prints what is left mounted. Run in the guest as root (vmssh.sh --script).
#   kill-move.sh ITEM [PATTERN]     default: move.sh cutover
pat="${2:-move.sh cutover}"
pid="$(pgrep -f "bash .*${pat}" | head -n 1)"
if [ -z "$pid" ]; then fail kill "no process matches 'bash .*$pat'"; exit 0; fi
pgid="$(ps -o pgid= -p "$pid" | tr -d ' ')"
info kill "killing process group $pgid (leader $pid): $(ps -o pid=,args= -g "$pgid" | head -n 8 | tr -s ' ' | tr '\n' '|' | cut -c1-300)"
kill -9 -- "-$pgid"
sleep 2
info kill "after the kill, mounts of the move: $(findmnt -rn -o TARGET | grep -E 'neo-move' | tr '\n' ' ')"
info kill "after the kill, mapper: $(ls /dev/mapper 2>/dev/null | grep -v control | tr '\n' ' ')"
info kill "services now: neo=$(systemctl is-active neo.service) docker=$(systemctl is-active docker.service)"
left="$(pgrep -g "$pgid" | tr '\n' ' ')"
[ -z "$left" ] && pass kill "the move was killed with SIGKILL (no trap)" || fail kill "processes of the group $pgid still run after the kill: $left"
