#!/usr/bin/env bash
# Item 5: blockresize on a running and a stopped domain, and with an external snapshot overlay in the chain.
. "$(dirname "$0")/lib.sh"

d=s5resize
nuke "$d"
rm -f "$work/$d".*
domxml "$d" qcow2
virsh define "$work/$d.xml" >/dev/null

item "05 stopped domain"
step virsh domblkinfo "$d" vda
step virsh blockresize "$d" vda 128M
step qemu-img resize "$work/$d.qcow2" 128M
step virsh domblkinfo "$d" vda

item "05 running domain"
step virsh start "$d"
sleep 3
step virsh blockresize "$d" vda 256M
step virsh domblkinfo "$d" vda
stepsh "virsh qemu-monitor-command $d --hmp 'info block' | head -8"
note "shrink request while running"
step virsh blockresize "$d" vda 128M
step virsh domblkinfo "$d" vda
step virsh blockresize "$d" vda --size 300M
step virsh blockresize "$d" vda 1G
step virsh domblkinfo "$d" vda
step qemu-img info -U "$work/$d.qcow2"

item "05 argument forms: bare number is KiB, unit suffixes"
step virsh blockresize "$d" vda 1048576
step virsh domblkinfo "$d" vda --human
step virsh blockresize "$d" vda 2G
step virsh blockresize "$d" "$work/$d.qcow2" 3G
step virsh domblkinfo "$d" vda --human

item "05 with an external snapshot overlay as the active layer"
step virsh snapshot-create-as "$d" o1 --disk-only --atomic --diskspec "vda,snapshot=external,file=$work/$d.o1.qcow2" --diskspec sda,snapshot=no
step virsh blockresize "$d" vda 4G
step virsh domblkinfo "$d" vda --human
stepsh "qemu-img info -U --backing-chain $work/$d.o1.qcow2 | grep -E 'image:|virtual size'"
step virsh destroy "$d"
note "same, stopped: virsh refuses, qemu-img resize on the top layer"
step virsh blockresize "$d" vda 5G
step qemu-img resize "$work/$d.o1.qcow2" 5G
step virsh domblkinfo "$d" vda --human
nuke "$d"

item "05 raw disk, running"
d=s5raw
nuke "$d"
rm -f "$work/$d".*
domxml "$d" qcow2
qemu-img create -q -f raw "$work/$d.qcow2" 64M
sed -i "0,/<driver name='qemu' type='qcow2'\/>/s//<driver name='qemu' type='raw'\/>/" "$work/$d.xml"
step virsh define "$work/$d.xml"
step virsh start "$d"
sleep 3
step virsh blockresize "$d" vda 128M
step virsh domblkinfo "$d" vda --human
nuke "$d"

item "05 the guest sees the new size (Alpine live guest, virtio-blk vda)"
bootguest s5g
gsh s5g 'blockdev --getsize64 /dev/vda'
step virsh blockresize s5g vda 192M
gsh s5g 'blockdev --getsize64 /dev/vda' 'dmesg | grep -i -E "vda.*(detected|capacity)" | tail -2'
nuke s5g

item "05 stopped domain through a libvirt directory pool (vol-resize), as the design intends for the offline path"
rm -rf "$work/pool"
install -d -o libvirt-qemu -g libvirt-qemu -m 0755 "$work/pool"
step virsh pool-define-as s5pool dir --target "$work/pool"
step virsh pool-start s5pool
step virsh vol-create-as s5pool s5vol.qcow2 64M --format qcow2
step virsh vol-resize s5vol.qcow2 256M --pool s5pool
step virsh vol-info s5vol.qcow2 --pool s5pool
step virsh vol-resize s5vol.qcow2 64M --pool s5pool
step virsh vol-resize s5vol.qcow2 64M --pool s5pool --shrink
note "a leading + without --delta is not a delta"
step virsh vol-resize s5vol.qcow2 +64M --pool s5pool
step virsh vol-info s5vol.qcow2 --pool s5pool
step virsh vol-resize s5vol.qcow2 64M --pool s5pool --delta
step virsh vol-info s5vol.qcow2 --pool s5pool
stepsh "ls -l $work/pool; qemu-img info $work/pool/s5vol.qcow2 | grep -E 'virtual size|format'"
step runuser -u user -- qemu-img resize "$work/pool/s5vol.qcow2" 512M
step virsh vol-delete s5vol.qcow2 --pool s5pool
step virsh pool-destroy s5pool
step virsh pool-undefine s5pool
