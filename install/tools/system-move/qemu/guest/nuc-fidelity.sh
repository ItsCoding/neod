#!/bin/bash
# Makes the old host look like a NUC installed by the Debian installer, in the two places where the cloud image differs (run in the guest as root, once,
# before the checkpoint "base"):
#   /etc/fstab names / and /boot/efi by UUID= (the cloud image uses PARTUUID=; move.sh refuses that, and says so: the runbook asks for UUID=)
#   the firmware has an entry "debian" (shimx64.efi on the ESP, first in BootOrder), as grub-install makes it; the fresh NVRAM of QEMU only has the
#   automatic "UEFI QEMU HARDDISK" entries, which point to no partition, so `check` cannot tell which entry boots the disk
set -euo pipefail
root_uuid="$(findmnt -no UUID /)"
esp_uuid="$(findmnt -no UUID /boot/efi)"
root_part="$(findmnt -no SOURCE /)"
esp_part="$(findmnt -no SOURCE /boot/efi)"
root_partuuid="$(blkid -s PARTUUID -o value "$root_part")"
esp_partuuid="$(blkid -s PARTUUID -o value "$esp_part")"
cp /etc/fstab /etc/fstab.m5-before
sed -i "s|^PARTUUID=$root_partuuid |UUID=$root_uuid |; s|^PARTUUID=$esp_partuuid |UUID=$esp_uuid |" /etc/fstab
echo "fstab now:"
cat /etc/fstab
disk="/dev/$(lsblk -no PKNAME "$esp_part")"
part="$(cat "/sys/class/block/$(basename "$esp_part")/partition")"
if ! efibootmgr | grep -q ' debian'; then
	efibootmgr --create --disk "$disk" --part "$part" --label debian --loader '\EFI\debian\shimx64.efi' >/dev/null
fi
efibootmgr -v | grep -i debian
# the new entry is first (efibootmgr --create puts it there); show the order
efibootmgr | grep BootOrder
