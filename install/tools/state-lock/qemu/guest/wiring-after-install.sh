#!/bin/bash
# Item 148 / 149 / 2 (E3b fix round 1): after the installer's SECOND run on the converted, unlocked host: the wiring is the same as after the conversion (rpcbind.socket wanted by
# neo-unlocked.target and by nothing in sockets.target / multi-user.target, the drop-ins are in place, no stray dependents). Prints CHECK lines.
set -u
HERE=/home/user/neo/install
. /home/user/neo/install/lib.sh
wants="$(ls /etc/systemd/system/neo-unlocked.target.wants/ 2>/dev/null | tr '\n' ' ')"
expect_match 148 "rpcbind.socket is wanted by neo-unlocked.target after the second run" 'rpcbind.socket' "$wants"
expect_empty 148 "rpcbind.socket / rpcbind.service are linked by nothing else (sockets.target, multi-user.target)" "$(ls /etc/systemd/system/sockets.target.wants/ /etc/systemd/system/multi-user.target.wants/ 2>/dev/null | grep -i rpcbind)"
expect_eq 148 "rpcbind.socket has its 50-neo-state.conf drop-in" 1 "$(ls /etc/systemd/system/rpcbind.socket.d/50-neo-state.conf 2>/dev/null | wc -l | tr -d ' ')"
expect_empty 148 "state_lock_stray_dependents is empty after the second run" "$(state_lock_stray_dependents 2>&1)"
expect_eq 148 "the default target is still neo-locked.target" neo-locked.target "$(systemctl get-default)"
expect_eq 148 "state-lock.conf names the volume (second run did not unconfigure it)" 1 "$([ -s /etc/neo/state-lock.conf ] && echo 1 || echo 0)"
expect_eq 148 "the resolved LLMNR drop-in is still there" 1 "$([ -f /etc/systemd/resolved.conf.d/50-neo-no-llmnr.conf ] && echo 1 || echo 0)"
expect_match 148 "rpcbind.socket is active (unlocked)" active "$(systemctl is-active rpcbind.socket)"
