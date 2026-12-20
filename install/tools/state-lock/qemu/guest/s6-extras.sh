#!/bin/bash
# Items 16, 27, 28, 35, 41, 42 and 6 (the page exits after the unlock): small checks on the converted, unlocked host that need only reading. Prints CHECK lines.
set -u
# 35 rpc_pipefs
expect_eq 35 "nfs.conf puts pipefs in /run/rpc_pipefs" "/run/rpc_pipefs" "$(nfsconf --get general pipefs-directory 2>/dev/null)"
expect_match 35 "rpc_pipefs.target names run-rpc_pipefs.mount" 'run-rpc_pipefs.mount' "$(systemctl cat rpc_pipefs.target 2>&1)"
pf="$(findmnt -T /var/lib/nfs/rpc_pipefs -no FSTYPE 2>/dev/null)"
case "$pf" in rpc_pipefs) fail 35 "an rpc_pipefs mount sits at /var/lib/nfs/rpc_pipefs" ;; *) pass 35 "no rpc_pipefs mount below the bind of /var/lib/nfs (the folder is on: $pf)" ;; esac
st="$(systemctl is-failed nfs-blkmap 2>/dev/null)"
case "$st" in failed) fail 35 "nfs-blkmap failed" ;; *) pass 35 "nfs-blkmap is $st (never failed)" ;; esac
# 28 / 27 nfs-client after the unlock
expect_eq 28 "nfs-client.target is active after the unlock" active "$(systemctl is-active nfs-client.target)"
expect_match 28 "the NAS share is mounted as NFS v3 with nolock" 'vers=3.*nolock|nolock.*vers=3' "$(findmnt -no OPTIONS /mnt/neo/secretshare 2>/dev/null)"
expect_match 27 "/var/lib/nfs (sm, the NSM state) is the volume's bind" 'neo-state' "$(findmnt -T /var/lib/nfs/sm -no SOURCE 2>/dev/null)"
info 27 "rpc-statd-notify: $(systemctl is-active rpc-statd-notify 2>&1) ($(systemctl show rpc-statd-notify -p Result --value 2>/dev/null))"
# 42 AppArmor profiles of libvirt on the volume
expect_match 42 "/etc/apparmor.d/libvirt is on the volume" 'neo-state' "$(findmnt -T /etc/apparmor.d/libvirt -no SOURCE 2>/dev/null)"
# 41 the pipefs warning of verify.sh: not printed with the Debian nfs.conf
v="$(bash /home/user/neo/install/verify.sh 2>&1 | grep -ci 'rpc_pipefs' || true)"
expect_eq 41 "verify.sh prints no rpc_pipefs line (warning) on this host" 0 "$v"
# 6 the lock page has exited after the unlock
expect_match 6 "neo-unlock-web is not running any more after the unlock" 'inactive|failed|unknown' "$(systemctl is-active neo-unlock-web 2>&1)"
expect_empty 6 "nothing listens on 443 of the LAN address after the unlock (no Caddy here, so the lock page is gone and nothing took its place)" "$(ss -H -ltn 'sport = :443' | head -2)"
# 16 ordering from the journal: everything that needs the state started after neo-state-binds finished
mono() { journalctl -b -o short-monotonic --no-pager -u "$1" 2>/dev/null | grep -E "Started|Finished" | head -1 | sed -E 's/^\[ *([0-9.]+)\].*/\1/'; }
binds="$(mono neo-state-binds.service)"
for u in containerd.service docker.service libvirtd.service virtlogd.service neo.service; do
	t="$(mono $u)"
	if [ -z "$t" ]; then info 16 "$u: no Started line in this boot"; continue; fi
	if awk -v a="$t" -v b="$binds" 'BEGIN { exit !(a + 0 > b + 0) }'; then pass 16 "$u started at $t s, after neo-state-binds finished at $binds s"; else fail 16 "$u started at $t s, NOT after neo-state-binds ($binds s)"; fi
done
# 28 sm-notify (rpc-statd-notify) ran after the binds, so it read the volume's /var/lib/nfs
sn="$(mono rpc-statd-notify.service)"
if [ -z "$sn" ]; then info 28 "rpc-statd-notify.service: no Started line in this boot ($(systemctl is-active rpc-statd-notify 2>&1))"; elif awk -v a="$sn" -v b="$binds" 'BEGIN { exit !(a + 0 > b + 0) }'; then pass 28 "rpc-statd-notify (sm-notify) ran at $sn s, after neo-state-binds ($binds s): it saw the volume's /var/lib/nfs"; else fail 28 "rpc-statd-notify ran at $sn s, NOT after neo-state-binds ($binds s)"; fi
# 41 the other half: without the pipefs line of nfs.conf the default is below /var/lib/nfs and verify.sh warns (restored afterwards)
cp -p /etc/nfs.conf /var/tmp/nfs.conf.neo-bak
sed -i '/^[[:space:]]*pipefs-directory/d' /etc/nfs.conf
v2="$(bash /home/user/neo/install/verify.sh 2>&1 | grep -ci 'rpc_pipefs' || true)"
cp -p /var/tmp/nfs.conf.neo-bak /etc/nfs.conf && rm -f /var/tmp/nfs.conf.neo-bak
if [ "${v2:-0}" -gt 0 ]; then pass 41 "with the pipefs-directory line removed from /etc/nfs.conf, verify.sh prints the rpc_pipefs warning ($v2 line(s))"; else fail 41 "verify.sh printed no rpc_pipefs line after the pipefs-directory line was removed"; fi
# 12 the Notes bind: only a note when this VM has no Notes share
nb="$(findmnt -no SOURCE,FSTYPE /var/lib/neonotesnas 2>/dev/null | tr '\n' ' ')"
info 12 "Notes mount point: ${nb:-no Notes share in this VM}"
