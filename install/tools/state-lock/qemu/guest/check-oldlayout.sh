#!/bin/bash
# After a rollback and a normal boot (item 98): the old layout runs as before the conversion.
set -u
for u in neo docker libvirtd; do for _ in $(seq 1 60); do [ "$(systemctl is-active $u 2>/dev/null)" = active ] && break; sleep 3; done; expect_eq 98 "$u is active" active "$(systemctl is-active $u 2>/dev/null)"; done
expect_eq 98 "default target is multi-user.target" multi-user.target "$(systemctl get-default)"
[ ! -e /etc/neo/state-lock.conf ] && pass 98 "no state-lock.conf" || fail 98 "state-lock.conf is still there"
[ ! -e /etc/neo/conversion-window ] && pass 98 "no conversion-window marker on the root" || fail 98 "marker still there"
for u in neo.service docker.service; do
	exists="$(ls /etc/systemd/system/$u.d 2>/dev/null | grep -E '^(48|50|51|60|61)-neo' | tr '\n' ' ')"
	expect_empty 98 "no drop-in left for $u" "$exists"
done
expect_eq 98 "the root is one partition again (no partition besides the ESP and the root)" 2 "$(lsblk -nro NAME,TYPE /dev/sda | awk '$2 == "part"' | wc -l | tr -d ' ')"
expect_eq 98 "the stack's data is back" "data of secretstack" "$(docker run --rm --network none -v secretstack_data:/d busybox:1.37 cat /d/file 2>&1 | head -1)"
expect_match 98 "the machine secretvm is defined" secretvm "$(virsh list --all --name)"
ls /mnt/neo/secretshare >/dev/null 2>&1
expect_match 98 "the NAS share mounts again" nfs "$(findmnt -no FSTYPE /mnt/neo/secretshare 2>/dev/null)"
expect_match 98 "root is the whole disk" '^1[0-9][0-9]' "$(df -BG --output=size / | tail -1 | tr -d ' G')"
ss_="$(swapon --show --noheadings | awk '{print $1}' | tr '\n' ' ')"
info 98 "swap: ${ss_:-none}"
echo "system: $(systemctl is-system-running 2>&1)"
# E3b fix round 1 (items 145, 147): what the scrub and the rollback leave behind on the root
root_dev="$(findmnt -no SOURCE /)"
expect_match 147 "the root file system has its journal again" has_journal "$(tune2fs -l "$root_dev" 2>/dev/null | grep '^Filesystem features:')"
# review 15, N1: Debian 13's root has orphan_file; e2fsck on a root without journal (a cut inside the scrub, then the rollback) cleared it, and the rollback now puts it back
expect_match 155 "the root file system has ext4's orphan_file feature again" orphan_file "$(tune2fs -l "$root_dev" 2>/dev/null | grep '^Filesystem features:')"
[ ! -e /.neo-zero-fill ] && pass 147 "no .neo-zero-fill on the root" || fail 147 "/.neo-zero-fill is still there"
[ ! -e /dev/sda3 ] && pass 147 "no partition 3 (the stopped step-5 partition is gone)" || fail 147 "/dev/sda3 exists"
expect_match 147 "e2fsck finds the root clean" 'clean|^$' "$(dumpe2fs -h "$root_dev" 2>/dev/null | sed -n 's/^Filesystem state: *//p')"
[ ! -e /etc/systemd/resolved.conf.d/50-neo-no-llmnr.conf ] && pass 149 "no LLMNR drop-in for resolved after the rollback" || fail 149 "the resolved LLMNR drop-in is still there"
[ ! -e /etc/NetworkManager/conf.d/50-neo-no-llmnr.conf ] && pass 149 "no LLMNR drop-in for NetworkManager after the rollback" || fail 149 "the NetworkManager LLMNR drop-in is still there"
