#!/bin/bash
# runs with M=/mnt/t (through 23-with-target.sh): NetworkManager becomes the only network manager of the target (what the NUC has).
# The cloud image configures the NIC through netplan -> systemd-networkd, which also tells NetworkManager to leave the interface alone (unmanaged).
set -x
rm -f "$M"/etc/netplan/*.yaml
chroot "$M" systemctl mask systemd-networkd.service systemd-networkd.socket systemd-networkd-wait-online.service 2>&1 | tail -2
ls "$M/etc/netplan/" "$M/etc/NetworkManager/system-connections/"
