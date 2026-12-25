#!/usr/bin/env bash
# Prepares a hosted Ubuntu runner for the two-disk proof (run as the runner user; uses sudo): the tools of the QEMU harness, access to /dev/kvm, room on the disk.
# Nothing here touches anything but the runner.
set -euo pipefail
echo "::group::free disk space"
sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /usr/local/.ghcup /usr/local/share/boost /usr/share/swift /opt/hostedtoolcache/CodeQL
df -h / /mnt || true
echo "::endgroup::"
echo "::group::packages"
sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends qemu-system-x86 qemu-utils ovmf expect genisoimage netcat-openbsd openssh-client curl imagemagick jq
echo "::endgroup::"
# KVM: the device is there on a hosted x64 runner but belongs to root; the udev rule is the documented way to let the runner user use it
if [ -e /dev/kvm ]; then
	echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules >/dev/null
	sudo udevadm control --reload-rules
	sudo udevadm trigger --name-match=kvm
fi
if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then echo "KVM: usable"; else echo "KVM: NOT usable (the harness falls back to TCG: every run is slow and every number is marked TCG)"; fi
ls -l /dev/kvm 2>&1 || true
qemu-system-x86_64 --version | head -n 1
