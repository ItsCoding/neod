#!/bin/bash
# Item 149 (E3b review 14, m7), after the unlock: rpcbind.socket is active and answers (it was held back until the unlock), the NFS v3 share is mounted, the LLMNR drop-ins are in
# place and resolved listens for nothing on 5355. Prints CHECK lines.
set -u
expect_eq 149 "rpcbind.socket is active after the unlock" active "$(systemctl is-active rpcbind.socket 2>&1)"
expect_match 149 "rpcinfo -p localhost lists the portmapper" 'portmapper' "$(rpcinfo -p localhost 2>&1)"
expect_match 149 "the NAS share is mounted as NFS v3" 'vers=3' "$(findmnt -no OPTIONS /mnt/neo/secretshare 2>/dev/null)"
expect_match 149 "111 listens after the unlock" ':111' "$(ss -H -ltn 2>/dev/null | awk '{ print $4 }' | tr '\n' ' ')"
[ -f /etc/systemd/resolved.conf.d/50-neo-no-llmnr.conf ] && pass 149 "the resolved LLMNR drop-in is in place: $(grep -v '^#' /etc/systemd/resolved.conf.d/50-neo-no-llmnr.conf | tr '\n' ' ')" || fail 149 "no resolved LLMNR drop-in"
expect_empty 149 "nothing listens on UDP/TCP 5355" "$(ss -H -lnu 2>/dev/null | awk '$4 ~ /:5355$/ || $5 ~ /:5355$/')$(ss -H -ltn 2>/dev/null | awk '$4 ~ /:5355$/')"
expect_match 149 "resolved reports LLMNR as off" 'Protocols: .*-LLMNR' "$(resolvectl status 2>&1 | head -n 12)"
