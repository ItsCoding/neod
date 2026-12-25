#!/bin/bash
# Spike S8 (part 2): opens the target again, fixes what the cloud image's GRUB drop-in does to root=, then measures GRUB_DEFAULT=saved + grub-set-default with
# two kernel entries (the second is a renamed copy of the same kernel and initrd, only to tell the entries apart in /proc/cmdline) and its survival of update-grub.
set -euo pipefail
PW='spike-pw-0123456789'
M=/mnt/t
nv="/dev/$(lsblk -dn -o NAME,SERIAL | awk '$2 == "NEOMOVE000002" { print $1 }')"
umount -R "$M" 2>/dev/null || true
cryptsetup close neo-root 2>/dev/null || true
printf '%s' "$PW" | cryptsetup open --key-file=- "${nv}p3" neo-root
mount /dev/mapper/neo-root "$M"
mount "${nv}p2" "$M/boot"
mount "${nv}p1" "$M/boot/efi"
for d in dev dev/pts proc sys run; do mount --bind "/$d" "$M/$d"; done
mount -t efivarfs efivarfs "$M/sys/firmware/efi/efivars" 2>/dev/null || true

info S8 "BEFORE the fix: $(grep -c 'root=PARTUUID= ' "$M/boot/grub/grub.cfg") entries with an empty root=PARTUUID= (cloud image drop-in 10_cloud.cfg: GRUB_DISABLE_LINUX_UUID=true)"
rm -f "$M/etc/default/grub.d/10_cloud.cfg" "$M/etc/default/grub.d/15_timeout.cfg"
cat >"$M/etc/default/grub.d/neo-preboot.cfg" <<'EOF'
GRUB_DEFAULT=saved
GRUB_DISABLE_LINUX_PARTUUID=true
GRUB_TIMEOUT=3
EOF
chroot "$M" update-grub >/var/tmp/s8-update-grub2.log 2>&1
grep -nE 'root=' "$M/boot/grub/grub.cfg" | head -3
info S8 "after the fix: $(grep -c "root=UUID=$(blkid -s UUID -o value /dev/mapper/neo-root) " "$M/boot/grub/grub.cfg") entries with root=UUID=<ext4 inside LUKS>"
grep -nE 'set default|saved_entry|next_entry' "$M/boot/grub/grub.cfg" | head -8

# a second kernel entry: renamed copies of the same kernel and image
ver=6.12.122+deb13-amd64
old=6.12.99-spike-amd64
cp "$M/boot/vmlinuz-$ver" "$M/boot/vmlinuz-$old"
cp "$M/boot/initrd.img-$ver" "$M/boot/initrd.img-$old"
chroot "$M" update-grub >/var/tmp/s8-update-grub3.log 2>&1
echo "--- entries:"
grep -E "^\s*(menuentry|submenu)" "$M/boot/grub/grub.cfg" | grep -v recovery | sed -E "s/--class [a-z-]+ //g" | cut -c1-200
adv="$(grep -Eo "gnulinux-advanced-[0-9a-f-]+" "$M/boot/grub/grub.cfg" | head -1)"
ent="gnulinux-$old-advanced-${adv#gnulinux-advanced-}"
echo "advanced id: $adv ; entry id: $ent"
chroot "$M" grub-set-default "$adv>$ent"
info S8 "grub-set-default rc=$?; grubenv: $(chroot "$M" grub-editenv list | tr '\n' ' ')"
chroot "$M" update-grub >/var/tmp/s8-update-grub4.log 2>&1
info S8 "after another update-grub, grubenv: $(chroot "$M" grub-editenv list | tr '\n' ' ')"
# the ESP's grub.cfg after everything (does it still just search the /boot partition?)
cat "$M/boot/efi/EFI/debian/grub.cfg"
echo "boot partition uuid: $(blkid -s UUID -o value "${nv}p2")"
# what a grub-efi-amd64-signed upgrade would do: re-run grub-install
chroot "$M" grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian >/dev/null 2>&1
cat "$M/boot/efi/EFI/debian/grub.cfg"
sync
for d in sys/firmware/efi/efivars run sys proc dev/pts dev; do umount "$M/$d" 2>/dev/null || true; done
umount -R "$M"
cryptsetup close neo-root
