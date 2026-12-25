#!/bin/bash
# The host of the proof boots like a Debian installer's: root=UUID= on the kernel lines of grub.cfg. A Debian cloud image sets (in /etc/default/grub.d/10_cloud.cfg)
# GRUB_DISABLE_LINUX_PARTUUID= and GRUB_DISABLE_LINUX_UUID=true, so its grub.cfg says root=PARTUUID=<this partition>; a copy of it on another disk would name the
# OLD root, and the move's own check refuses that ("grub.cfg does not name the new root"), which is right. Run in the guest as root; safe to run again.
set -u
echo "CHECK INFO fidelity grub settings of the image: $(grep -hv '^#' /etc/default/grub.d/10_cloud.cfg 2>/dev/null | tr '\n' '|')"
cat >/etc/default/grub.d/99-m5-uuid.cfg <<'EOT'
unset GRUB_FORCE_PARTUUID
GRUB_DISABLE_LINUX_PARTUUID=true
GRUB_DISABLE_LINUX_UUID=false
EOT
update-grub >/dev/null 2>&1
echo "CHECK INFO fidelity grub.cfg kernel lines name: $(grep -E '^[[:space:]]*linux[[:space:]]' /boot/grub/grub.cfg | grep -o 'root=[^ ]*' | sort -u | tr '\n' ' ')"
grep -Eq '^[[:space:]]*linux[[:space:]].* root=UUID=' /boot/grub/grub.cfg || { echo "CHECK FAIL fidelity grub.cfg of the host still does not say root=UUID="; exit 1; }
