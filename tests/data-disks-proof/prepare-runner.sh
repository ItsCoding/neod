#!/usr/bin/env bash
# Prepares a hosted Ubuntu runner for the data disks proof (as the runner's user, with sudo): QEMU, /dev/kvm, room on the disk.
set -euo pipefail
sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /usr/local/.ghcup /usr/share/swift /opt/hostedtoolcache/CodeQL
# a mirror that does not answer is asked again, not waited for (a run hung here for ten minutes)
fetch=(-o Acquire::Retries=5 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15)
for try in 1 2 3; do
	if timeout 90 sudo apt-get "${fetch[@]}" update -qq &&
		timeout 240 sudo apt-get "${fetch[@]}" install -y -qq --no-install-recommends qemu-system-x86 qemu-utils ovmf cloud-image-utils openssh-client jq python3 >/dev/null; then break; fi
	[ "$try" -lt 3 ] || exit 1
	sleep 5
done
echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules >/dev/null
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=kvm --settle
if [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then
	echo "::error::this runner has no usable /dev/kvm"
	exit 1
fi
qemu-system-x86_64 --version | head -n 1
nproc
free -g | sed -n 2p
df -h / | tail -n 1
