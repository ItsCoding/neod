#!/bin/bash
# The owner's own preparation before G0 to G1, as docs/system-disk-move.md says it: the packages of "What you need > The tools on the host", the extracted release
# in ~/.neo/deploy/neo-<version>/ (G0 step 2), and the machine of the provisioned host running (and starting at boot), so that finish has something to compare.
# Run in the guest as root, once, on the provisioned host (provision.sh prep). Prints CHECK lines.
set -u
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
# the command of the runbook, word for word
apt-get install -y -qq attr dosfstools smartmontools efibootmgr rsync parted sqlite3 openssl cryptsetup-bin >/dev/null 2>&1
for t in getfattr mkfs.vfat smartctl efibootmgr rsync partprobe sqlite3 openssl cryptsetup; do
	command -v "$t" >/dev/null 2>&1 && pass prep "the runbook's package gives $t" || fail prep "$t is still missing after the runbook's apt command"
done
ver="$(cat /home/user/neo/VERSION)"
dir="/home/user/.neo/deploy/neo-$ver"
su - user -c "mkdir -p $dir && tar -xzf /home/user/neo-$ver-linux-amd64.tar.gz -C $dir" 2>&1 | tail -n 2
[ -f "$dir/neo/install/tools/system-move/move.sh" ] && pass prep "the move tool is in $dir/neo/install/tools/system-move/move.sh" || fail prep "no move.sh in $dir"
# the machine runs and starts with the host: a VM that runs but does not autostart would not run after the unlock (the runbook says so; D11)
virsh start secretvm >/dev/null 2>&1 || true
virsh autostart secretvm >/dev/null 2>&1 || true
virsh domstate secretvm 2>/dev/null | grep -q running && pass prep "the VM secretvm runs" || fail prep "the VM secretvm does not run: $(virsh domstate secretvm 2>&1 | head -n 1)"
virsh dominfo secretvm 2>/dev/null | grep -qi 'Autostart: *enable' && pass prep "the VM secretvm starts with the host" || fail prep "the VM secretvm has no autostart"
ls -l /etc/resolv.conf | awk '{ print "CHECK INFO prep /etc/resolv.conf is: " $0 }'
