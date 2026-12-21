#!/bin/bash
# Spike: opens the target (NVMe disk of the guest "a"), binds the chroot mounts and runs the guest script /home/user/target-edit.sh with M=/mnt/t, then closes it.
set -euo pipefail
PW='spike-pw-0123456789'
export M=/mnt/t
nv="/dev/$(lsblk -dn -o NAME,SERIAL | awk '$2 == "NEOMOVE000002" { print $1 }')"
umount -R "$M" 2>/dev/null || true
cryptsetup close neo-root 2>/dev/null || true
printf '%s' "$PW" | cryptsetup open --key-file=- "${nv}p3" neo-root
mount /dev/mapper/neo-root "$M"
mount "${nv}p2" "$M/boot"
mount "${nv}p1" "$M/boot/efi"
for d in dev dev/pts proc sys run; do mount --bind "/$d" "$M/$d"; done
export NV="$nv"
bash /home/user/target-edit.sh || echo "target-edit.sh failed rc=$?"
sync
for d in run sys proc dev/pts dev; do umount "$M/$d" 2>/dev/null || true; done
umount -R "$M"
cryptsetup close neo-root
