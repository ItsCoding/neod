#!/bin/bash
# runs with M=/mnt/t (through 23-with-target.sh): S4. What does cryptsetup-initramfs put into the image of a root on /dev/mapper/neo-root WITHOUT a crypttab entry, when our hook copies nothing?
img="$M/boot/initrd.img-6.12.122+deb13-amd64"
echo "image $(stat -c %s "$img") bytes"
echo "--- cryptsetup pieces in the image:"
lsinitramfs "$img" | grep -E 'cryptsetup|cryptroot|libargon2|argon2|dm-crypt|dm_crypt|libdevmapper|/dmsetup|libjson|libssl|libcrypto|aes|xts|/crypto/|askpass|crypttab' | head -40
echo "--- hooks that ran (initramfs-tools scripts of cryptsetup):"
lsinitramfs "$img" | grep -E '^scripts/.*/(crypt|neo|dropbear)' 
echo "--- modules present for the crypto path:"
lsinitramfs "$img" | grep -E 'kernel/(crypto|drivers/md)/' | sed 's#.*/##' | tr '\n' ' '
echo
echo "--- loaded size of the unpacked image:"
rm -rf /var/tmp/s4x; unmkinitramfs "$img" /var/tmp/s4x; du -sm /var/tmp/s4x/main 2>/dev/null || du -sm /var/tmp/s4x; rm -rf /var/tmp/s4x
