#!/bin/bash
# A machine for the data disks proof (run in the guest as root): make-machine.sh NAME FILE.qcow2. Its system is Debian's own kernel with busybox in
# memory. At every start it adds one to a number on its disk (sector 2048), flushed, so the disk says how often it was started; then it writes the time
# there each second (sector 4096). It powers off when it is asked to. Emulated (TCG): slow, and the same on every runner.
set -euo pipefail
name="$1" file="$2"
here=/var/lib/libvirt/images/proof-boot
if [ ! -e "$here/initrd" ]; then
	DEBIAN_FRONTEND=noninteractive apt-get install -y -qq busybox-static cpio >/dev/null
	w="$(mktemp -d)"
	mkdir -p "$w"/{bin,dev,proc,sys,m,etc/acpi/PWRF} "$here"
	cp /bin/busybox "$w/bin/busybox"
	i=10
	for m in virtio_pci virtio_blk evdev button; do
		while read -r how path _; do
			[ "$how" = insmod ] || continue
			n="$(basename "$path" .xz)"
			ls "$w/m" | grep -q -- "-$n\$" && continue
			i=$((i + 1))
			case "$path" in *.xz) xz -dc "$path" >"$w/m/$i-$n" ;; *) cp "$path" "$w/m/$i-$n" ;; esac
		done < <(modprobe --show-depends "$m" 2>/dev/null || true)
	done
	printf '#!/bin/busybox sh\nsync\npoweroff -f\n' >"$w/etc/acpi/PWRF/00000080"
	cat >"$w/init" <<'INIT'
#!/bin/busybox sh
/bin/busybox --install -s /bin
export PATH=/bin
mount -t devtmpfs d /dev; mount -t proc p /proc; mount -t sysfs s /sys
for m in /m/*; do insmod $m; done
while [ ! -b /dev/vda ]; do sleep 0.1; done
n=$(dd if=/dev/vda bs=512 skip=2048 count=1 2>/dev/null | tr -d '\0')
printf '%s' $((${n:-0} + 1)) >/n
dd if=/n of=/dev/vda bs=512 seek=2048 count=1 conv=sync,notrunc,fsync 2>/dev/null
echo "proof machine: start $(cat /n)"
acpid -l /dev/null
while sleep 1; do
	date +%s >/t
	dd if=/t of=/dev/vda bs=512 seek=4096 count=1 conv=sync,notrunc,fsync 2>/dev/null || echo "proof machine: cannot write"
done
INIT
	chmod +x "$w/init" "$w/etc/acpi/PWRF/00000080"
	(cd "$w" && find . | cpio -o -H newc --quiet | gzip) >"$here/initrd"
	cp "/boot/vmlinuz-$(uname -r)" "$here/vmlinuz"
	chmod 0755 "$here"; chmod 0644 "$here"/*
	rm -rf "$w"
fi
# 300 MB of data in a disk of 2 GB, holes in between
raw="$(mktemp -p /var/tmp)"
truncate -s 2G "$raw"
dd if=/dev/urandom of="$raw" bs=1M seek=16 count=300 conv=notrunc status=none
qemu-img convert -f raw -O qcow2 "$raw" "$file"
rm "$raw"
cat >/root/proof/machine.xml <<XML
<domain type='qemu'>
  <name>$name</name>
  <memory unit='MiB'>256</memory>
  <vcpu>1</vcpu>
  <os><type arch='x86_64' machine='q35'>hvm</type>
    <kernel>$here/vmlinuz</kernel><initrd>$here/initrd</initrd><cmdline>console=ttyS0 quiet</cmdline></os>
  <features><acpi/><apic/></features>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2' discard='unmap'/>
      <source file='$file'/>
      <target dev='vda' bus='virtio'/>
    </disk>
    <serial type='pty'/>
  </devices>
</domain>
XML
virsh -q define /root/proof/machine.xml
virsh -q pool-refresh neo-vms || true
