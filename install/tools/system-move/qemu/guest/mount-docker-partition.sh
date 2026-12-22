#!/bin/bash
# G6: makes /var/lib/docker a SEPARATE partition of an extra disk (serial NEOEXTRA000001, run.sh --extra), the way a host with its Docker data on its own partition
# looks: the data is copied over, the partition is mounted at /var/lib/docker (and named in /etc/fstab by UUID), Docker runs from it. Run in the guest as root.
set -u
dev="$(lsblk -dno NAME,SERIAL | awk '$2 == "NEOEXTRA000001" { print "/dev/" $1 }')"
[ -n "$dev" ] || { fail g6 "no extra disk with the serial NEOEXTRA000001"; exit 0; }
systemctl stop docker.service docker.socket containerd.service
parted -s "$dev" mklabel gpt mkpart docker ext4 1MiB 100%
partprobe "$dev"
udevadm settle
mkfs.ext4 -q -F "${dev}1"
mkdir -p /mnt/g6-docker
mount "${dev}1" /mnt/g6-docker
rsync -aHAX /var/lib/docker/ /mnt/g6-docker/
umount /mnt/g6-docker
mount "${dev}1" /var/lib/docker
uuid="$(blkid -s UUID -o value "${dev}1")"
echo "UUID=$uuid /var/lib/docker ext4 defaults 0 2" >>/etc/fstab
systemctl start containerd.service docker.service
findmnt /var/lib/docker >/dev/null && pass g6 "/var/lib/docker is its own partition ${dev}1 (UUID $uuid)" || fail g6 "/var/lib/docker is not mounted"
