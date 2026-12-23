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
# The VM of the provisioning is an empty disk, which ignores the ACPI shutdown request the cut-over sends (it rightly refuses: "these VMs did not shut down in time").
# A real machine answers it, so the disk gets CirrOS (21 MB, pinned by its sha256; the guest runs it under QEMU's own emulation inside this guest: it boots in a
# minute and its acpid shuts it down). It comes from the project's releases on GitHub, else from the project's site (download.cirros-cloud.net did not answer
# the CI runners in two runs in a row). The same pin for both.
if ! virsh domstate secretvm 2>/dev/null | grep -q running; then
	img=/var/lib/libvirt/images/neo-vms/secretvm-disk0.qcow2
	fetched=""
	for url in https://github.com/cirros-dev/cirros/releases/download/0.6.2/cirros-0.6.2-x86_64-disk.img https://download.cirros-cloud.net/0.6.2/cirros-0.6.2-x86_64-disk.img; do
		if curl -fsSL --connect-timeout 30 --retry 3 --retry-delay 20 --retry-all-errors -o /var/tmp/cirros.img "$url" &&
			echo '07e44a73e54c94d988028515403c1ed762055e01b83a767edf3c2b387f78ce00  /var/tmp/cirros.img' | sha256sum -c - >/dev/null 2>&1; then
			fetched="$url"
			break
		fi
		info prep "no CirrOS with the pinned sha256 from $url"
	done
	if [ -n "$fetched" ]; then
		info prep "CirrOS came from $fetched"
		cat /var/tmp/cirros.img >"$img"
		virsh setmaxmem secretvm 262144 --config >/dev/null 2>&1 || true
		virsh setmem secretvm 262144 --config >/dev/null 2>&1 || true
		pass prep "the disk of secretvm is CirrOS 0.6.2 (it answers ACPI shutdown)"
	else
		fail prep "CirrOS could not be fetched or its sha256 differs: the VM keeps an empty disk and will not shut down"
		# a base with such a VM is cached and then fails every cut-over of every group: end the build instead
		exit 1
	fi
	rm -f /var/tmp/cirros.img
fi
virsh start secretvm >/dev/null 2>&1 || true
virsh autostart secretvm >/dev/null 2>&1 || true
virsh domstate secretvm 2>/dev/null | grep -q running && pass prep "the VM secretvm runs" || fail prep "the VM secretvm does not run: $(virsh domstate secretvm 2>&1 | head -n 1)"
virsh dominfo secretvm 2>/dev/null | grep -qi 'Autostart: *enable' && pass prep "the VM secretvm starts with the host" || fail prep "the VM secretvm has no autostart"
ls -l /etc/resolv.conf | awk '{ print "CHECK INFO prep /etc/resolv.conf is: " $0 }'
