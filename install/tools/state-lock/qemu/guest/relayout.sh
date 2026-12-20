#!/bin/bash
# Copies this running, provisioned host onto a blank second disk (serial NEOEXTRA000001) in the partition layout of a small PC (a layout
# that was read from such a machine): a GPT disk with partition 1 = the EFI system partition (vfat, 1 MiB to 977 MiB, 976 MiB), partition 2 = the ext4 root (from sector 2000896 to
# the end of the disk), nothing else, and room behind the root. The model disk is a 512 GB SATA SSD /dev/sda; the harness disk is the same layout on 120 GiB
# (scaled: same order, numbering, types, start sectors). The file system UUID, label and the ESP's volume id are kept, so the GRUB of the copied ESP
# (it searches the root by UUID) and /etc/fstab (UUID= and LABEL=) work unchanged. Run in the guest as root; the host's services are stopped first so the copy is quiet.
set -euo pipefail
dev() { lsblk -dno NAME,SERIAL | awk -v s="$1" '$2 == s { print "/dev/" $1 }'; }
T="$(dev NEOEXTRA000001)"
[ -n "$T" ] || { echo "no disk with the serial NEOEXTRA000001"; exit 1; }
SRC_ROOT="$(findmnt -no SOURCE /)"
SRC_ESP="$(findmnt -no SOURCE /boot/efi)"
echo "source root $SRC_ROOT, esp $SRC_ESP, target $T"
lsblk -r -o NAME,SIZE,FSTYPE,UUID,LABEL "$T"
[ "$(lsblk -dno SIZE "$T" | tr -d ' ')" != "" ]
if ! command -v mkfs.vfat >/dev/null 2>&1; then apt-get install -y dosfstools >/dev/null; fi
RU="$(blkid -s UUID -o value "$SRC_ROOT")"
RL="$(blkid -s LABEL -o value "$SRC_ROOT" || true)"
EU="$(blkid -s UUID -o value "$SRC_ESP")"
EL="$(blkid -s LABEL -o value "$SRC_ESP" || true)"
RP="$(blkid -s PARTUUID -o value "$SRC_ROOT")"
EP="$(blkid -s PARTUUID -o value "$SRC_ESP")"
echo "root uuid $RU label $RL, esp volume id $EU label $EL, partuuids root $RP esp $EP"
systemctl stop neo.service neo-helper.service docker.service docker.socket containerd.service libvirtd.service libvirtd.socket virtlogd.service 2>/dev/null || true
sync
parted -s "$T" mklabel gpt mkpart ESP fat32 2048s 2000895s set 1 esp on mkpart root ext4 2000896s 100%
partprobe "$T"
udevadm settle
mkfs.vfat -F 32 -i "$(printf '%s' "$EU" | tr -d '-')" ${EL:+-n "$EL"} "${T}1" >/dev/null
mkfs.ext4 -q -F -U "$RU" ${RL:+-L "$RL"} "${T}2"
mkdir -p /mnt/relayout-root /mnt/relayout-esp
mount "${T}2" /mnt/relayout-root
mount "${T}1" /mnt/relayout-esp
rsync -aHAXx --numeric-ids --sparse / /mnt/relayout-root/
# the ESP: vfat holds no owners, modes or links
rsync -rt --no-perms --no-owner --no-group /boot/efi/ /mnt/relayout-esp/
sync
umount /mnt/relayout-esp /mnt/relayout-root
rmdir /mnt/relayout-esp /mnt/relayout-root
# the kernel command line says root=PARTUUID=...: the copy keeps the source partitions' GUIDs (the first attempt without this dropped to the initramfs shell)
if ! command -v sgdisk >/dev/null 2>&1; then apt-get install -y gdisk >/dev/null; fi
sgdisk -u "1:$EP" -u "2:$RP" "$T" >/dev/null
partprobe "$T"
udevadm settle
parted -ms "$T" unit s print
sgdisk -p "$T" 2>/dev/null || true
lsblk -r -o NAME,SIZE,TYPE,FSTYPE,UUID,LABEL,PARTTYPENAME "$T"
echo "RELAYOUT-DONE"
