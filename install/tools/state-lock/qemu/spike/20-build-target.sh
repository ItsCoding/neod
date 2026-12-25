#!/bin/bash
# Spike: builds the encrypted target on the NVMe disk (serial NEOMOVE000002) from the running guest: ESP 1G + /boot 2G + LUKS2 (rest minus 48G) holding ext4
# with the whole system copied by rsync, a chroot boot chain (grub-install, update-grub, update-initramfs with the prototype hook) and NetworkManager as the
# network manager (as on the NUC). Measures S4 (cryptsetup-initramfs on a root without crypttab) and S8 (GRUB with a separate /boot) on the way.
# Args: [TS_STATE_IN_TARGET]  (default /etc/neo/preboot/ts-unlock/tailscaled.state, the separate locked-mode node)
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
PW='spike-pw-0123456789'
TS_STATE_T="${1:-/etc/neo/preboot/ts-unlock/tailscaled.state}"
nv="/dev/$(lsblk -dn -o NAME,SERIAL | awk '$2 == "NEOMOVE000002" { print $1 }')"
[ -b "$nv" ] || { echo "no nvme"; exit 1; }
command -v mkfs.vfat >/dev/null || apt-get install -y -qq dosfstools
M=/mnt/t
umount -R "$M" 2>/dev/null || true
cryptsetup close neo-root 2>/dev/null || true

info S8 "partitioning $nv ($(lsblk -dn -o SIZE "$nv"))"
wipefs -a "$nv" >/dev/null
sgdisk -Z "$nv" >/dev/null
sgdisk -n 1:2048:+1G -t 1:EF00 -c 1:neo-esp "$nv" >/dev/null
sgdisk -n 2:0:+2G -t 2:8300 -c 2:neo-boot "$nv" >/dev/null
sgdisk -n 3:0:-48G -t 3:8309 -c 3:neo-luks "$nv" >/dev/null
partprobe "$nv"
udevadm settle
p1="${nv}p1"
p2="${nv}p2"
p3="${nv}p3"
mkfs.vfat -F 32 -n NEOESP "$p1" >/dev/null
mkfs.ext4 -q -F -L neo-boot "$p2"
t0=$(date +%s)
printf '%s' "$PW" | cryptsetup luksFormat --batch-mode --type luks2 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000 --key-file=- "$p3"
info S6 "luksFormat (argon2id 512 MiB, iter-time 2000) took $(( $(date +%s) - t0 )) s under TCG"
printf '%s' "$PW" | cryptsetup open --key-file=- "$p3" neo-root
mkfs.ext4 -q -F -L neo-root /dev/mapper/neo-root
mkdir -p "$M"
mount /dev/mapper/neo-root "$M"
mkdir -p "$M/boot"
mount "$p2" "$M/boot"
mkdir -p "$M/boot/efi"
mount "$p1" "$M/boot/efi"

t0=$(date +%s)
rsync -aHAXx --exclude='/boot/*' --exclude='/mnt/*' --exclude='/var/tmp/*' --exclude='/home/user/*.xz' --exclude='/home/user/proto' --exclude='/root/*' / "$M/"
rsync -a /boot/vmlinuz-* /boot/config-* /boot/System.map-* "$M/boot/"
info S8 "rsync of the system took $(( $(date +%s) - t0 )) s; target uses $(df -h --output=used "$M" | tail -1 | tr -d ' ')"

root_uuid="$(blkid -s UUID -o value /dev/mapper/neo-root)"
boot_uuid="$(blkid -s UUID -o value "$p2")"
esp_uuid="$(blkid -s UUID -o value "$p1")"
luks_partuuid="$(blkid -s PARTUUID -o value "$p3")"
luks_uuid="$(cryptsetup luksUUID "$p3")"
cat >"$M/etc/fstab" <<EOF
/dev/mapper/neo-root / ext4 defaults,errors=remount-ro 0 1
UUID=$boot_uuid /boot ext4 defaults 0 2
UUID=$esp_uuid /boot/efi vfat umask=0077 0 1
EOF
rm -f "$M/etc/crypttab"
info S4 "target fstab: root=/dev/mapper/neo-root (ext4 uuid $root_uuid), no crypttab; luks uuid $luks_uuid partuuid $luks_partuuid"

# network: NetworkManager takes over (as on the NUC); cloud-init and systemd-networkd off
touch "$M/etc/cloud/cloud-init.disabled"
rm -f "$M"/etc/systemd/network/*.network
chroot "$M" systemctl disable systemd-networkd.service systemd-networkd.socket systemd-networkd-wait-online.service >/dev/null 2>&1 || true
chroot "$M" systemctl enable NetworkManager.service >/dev/null 2>&1
install -d "$M/etc/NetworkManager/system-connections"
cat >"$M/etc/NetworkManager/system-connections/neo-lan.nmconnection" <<'EOF'
[connection]
id=neo-lan
type=ethernet
interface-name=enp0s2
autoconnect=true

[ipv4]
method=auto

[ipv6]
method=ignore
EOF
chmod 0600 "$M/etc/NetworkManager/system-connections/neo-lan.nmconnection"
# the host's own tailscaled keeps its state in /var/lib/tailscale (copied by rsync, untouched)

# the prototype's configuration inside the target
install -d -m 0700 "$M/etc/neo/preboot"
printf 'PARTUUID=%s\nIFACE=enp0s2\nTS_FLAGS=""\n' "$luks_partuuid" >"$M/etc/neo/preboot/conf.env"
sed -i "s#^TS_STATE=.*#TS_STATE=$TS_STATE_T#" "$M/etc/neo/preboot/spike.env"

# dropbear: port 2222, no password, no forwarding; the harness key unrestricted (for the measurements) and a second, forced-command key (S3)
install -d "$M/etc/dropbear/initramfs"
cat >"$M/etc/dropbear/initramfs/dropbear.conf" <<'EOF'
DROPBEAR_OPTIONS="-p 2222 -s -j -k -I 600"
EOF
[ -f /root/spike-restricted ] || ssh-keygen -q -t ed25519 -N '' -C spike-restricted -f /root/spike-restricted
{
	cat /home/user/.ssh/authorized_keys
	printf 'command="/bin/echo forced-command-ok:$SSH_ORIGINAL_COMMAND",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty %s\n' "$(cat /root/spike-restricted.pub)"
} >"$M/etc/dropbear/initramfs/authorized_keys"
chmod 0600 "$M/etc/dropbear/initramfs/authorized_keys"

# chroot with the usual binds
for d in dev dev/pts proc sys run; do mount --bind "/$d" "$M/$d"; done
mount -t efivarfs efivarfs "$M/sys/firmware/efi/efivars" 2>/dev/null || true
ver="$(ls "$M"/boot/vmlinuz-* | head -1 | sed 's#.*/vmlinuz-##')"
info S4 "kernel $ver"
rm -f "$M"/boot/initrd.img-* "$M/etc/initramfs-tools/hooks/growroot" 2>/dev/null || true

t0=$(date +%s)
chroot "$M" update-initramfs -c -k "$ver" >/var/tmp/s4-initramfs-build.log 2>&1 || info S4 "update-initramfs FAILED rc=$?"
info S1 "update-initramfs in the target took $(( $(date +%s) - t0 )) s; image $(stat -c %s "$M/boot/initrd.img-$ver") bytes"
cp /var/tmp/s4-initramfs-build.log /var/tmp/s4-initramfs-build.keep
echo "----- update-initramfs output (S4) -----"
cat /var/tmp/s4-initramfs-build.log

# GRUB (S8)
chroot "$M" grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian >/var/tmp/s8-grub-install.log 2>&1 || info S8 "grub-install FAILED"
chroot "$M" grub-install --target=x86_64-efi --efi-directory=/boot/efi --removable >>/var/tmp/s8-grub-install.log 2>&1 || info S8 "grub-install --removable FAILED"
echo "----- grub-install output (S8) -----"
cat /var/tmp/s8-grub-install.log
chroot "$M" update-grub >/var/tmp/s8-update-grub.log 2>&1 || info S8 "update-grub FAILED"
echo "----- update-grub output (S8) -----"
cat /var/tmp/s8-update-grub.log
echo "----- ESP contents + EFI/debian/grub.cfg (S8) -----"
find "$M/boot/efi" -type f | sort
cat "$M/boot/efi/EFI/debian/grub.cfg"
echo "----- grub.cfg linux/initrd/root lines (S8) -----"
grep -nE 'search|set root|root=|linux |initrd |menuentry |submenu|set default|savedefault|load_env' "$M/boot/grub/grub.cfg" | head -40
echo "----- lsinitramfs of the target image (S1/S4) -----"
lsinitramfs "$M/boot/initrd.img-$ver" | grep -E 'neo-preboot|cryptsetup|tailscale|dnsmasq|dropbear|passwd|ca-certificates|hosts|resolv|modules.*(dm-crypt|tun)\.ko|libargon2|libcryptsetup' | head -60
ls -la "$M/boot"

# keep a copy of the build logs on the host side of the guest, then clean up
cp /var/tmp/s4-initramfs-build.log /var/tmp/s8-*.log /root/ 2>/dev/null || true
sync
for d in sys/firmware/efi/efivars run sys proc dev/pts dev; do umount "$M/$d" 2>/dev/null || true; done
umount -R "$M"
cryptsetup close neo-root
info S8 "target built: luks partuuid $luks_partuuid"
