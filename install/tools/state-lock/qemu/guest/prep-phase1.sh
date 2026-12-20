#!/bin/bash
# What a booted, normal host needs before phase 1 (run in the guest as root): a swapfile like the NUC's (/swapfile in fstab: MUST-PROVE items 11 and 122,
# the visit wipes it), the lock page certificate that neo would copy from Caddy (QEMU has no ACME: the harness's own, fake-cert.sh), and readable-root.sh.
set -uo pipefail
if [ ! -f /swapfile ]; then
	fallocate -l 1G /swapfile
	chmod 0600 /swapfile
	mkswap /swapfile >/dev/null
	echo '/swapfile none swap sw 0 0' >>/etc/fstab
	systemctl daemon-reload
	swapon /swapfile
	echo "swapfile added"
fi
swapon --show --noheadings
cd /home/user/neo
# the group neo-unlock and the folder are made by the first call; the fake certificate (owner root, group neo-unlock) needs both
bash install/tools/state-lock/readable-root.sh prepare --wait-minutes 0 >/dev/null 2>&1
bash /home/user/harness/fake-cert.sh >/dev/null
bash install/tools/state-lock/readable-root.sh prepare --wait-minutes 1 2>&1 | tail -6
