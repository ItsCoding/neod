#!/bin/bash
# Makes the cloud image look like the NUC: the stock Debian kernel (the cloud kernel has no USB support, so the "USB" disk would not exist) and the
# tools the scenarios use inside the guest. Run in the guest as root; the guest reboots at the end (the caller waits for ssh again).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq linux-image-amd64 cryptsetup parted rsync sqlite3 attr acl strace xz-utils curl ca-certificates gdisk kbd psmisc bc jq
# one kernel only: the next boot is the same kernel the live stick and the NUC use
apt-get purge -y -qq 'linux-image-*-cloud-amd64' || true
update-grub 2>&1 | tail -3
echo "installed: $(dpkg -l 'linux-image-*' | awk '/^ii/ { print $2 }' | tr '\n' ' ')"
systemctl reboot --no-block
