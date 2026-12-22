#!/usr/bin/env bash
# The AppArmor watchdog proof (review I-A), on a CI runner with KVM: boots Debian 13's generic cloud image (the standard kernel) as a
# throwaway VM with an emulated i6300esb watchdog, runs guest.sh in it through cloud-init and reads its "NEO-PROOF" lines from the
# serial console. Passes when, with stage 65's rule, the state is "enforced", libvirtd's open of /dev/watchdog is refused and the VM
# lives on, and when, without the rule (control), the same refresh fires the watchdog (QEMU powers the VM off). Never run it on a
# machine you care about: it needs /dev/kvm and downloads the image (about 400 MB) from cloud.debian.org.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
WORK="${1:-$(mktemp -d)}"
# A dated build, with its SHA-512 from that build's SHA512SUMS: the image is checked before use, and a new Debian build cannot turn a run
# red. To move on: pick a newer folder under https://cloud.debian.org/images/cloud/trixie/ and take its line from SHA512SUMS.
IMAGE_URL="https://cloud.debian.org/images/cloud/trixie/20261217-2695/debian-13-generic-amd64-20261217-2695.qcow2"
IMAGE_SHA512="9f1a8c1fbca490070086a4c815400a9e6da6815aabe14cc855f295177feb51b4d24eb88beeafcd8979231f7b0571b03cea264aa4a1c4eb8e18fcbcf8fb953c96"
mkdir -p "$WORK"
cd "$WORK"

[ -f base.qcow2 ] || curl -fsSL --retry 3 -o base.qcow2 "$IMAGE_URL"
echo "$IMAGE_SHA512  base.qcow2" | sha512sum -c --quiet - || {
	rm -f base.qcow2
	echo "PROOF FAILED: the Debian image does not have the pinned SHA-512" >&2
	exit 1
}
rm -f disk.qcow2 seed.iso console.log
qemu-img create -q -f qcow2 -b base.qcow2 -F qcow2 disk.qcow2 8G

b64() { base64 -w0 "$1"; }
cat >user-data <<EOF
#cloud-config
write_files:
  - path: /root/neo/lib.sh
    encoding: b64
    content: $(b64 "$ROOT/install/lib.sh")
  - path: /root/neo/65-virtualization.sh
    encoding: b64
    content: $(b64 "$ROOT/install/stages/65-virtualization.sh")
  - path: /root/neo/guest.sh
    encoding: b64
    permissions: "0755"
    content: $(b64 "$HERE/guest.sh")
runcmd:
  - [bash, /root/neo/guest.sh]
EOF
printf 'instance-id: neo-apparmor-proof\nlocal-hostname: neo-host\n' >meta-data
cloud-localds seed.iso user-data meta-data

# -no-reboot and the watchdog action: a fired watchdog ends QEMU instead of booting again
status=0
timeout 900 qemu-system-x86_64 \
	-machine q35,accel=kvm -cpu host -m 2048 -smp 2 \
	-drive file=disk.qcow2,if=virtio,format=qcow2 \
	-drive file=seed.iso,if=virtio,format=raw,readonly=on \
	-device i6300esb -action watchdog=poweroff -no-reboot \
	-netdev user,id=n0 -device virtio-net-pci,netdev=n0 \
	-display none -serial file:console.log -monitor none || status=$?

grep -a 'NEO-PROOF' console.log || true
echo "qemu exit status: $status"
proof() { grep -aq "NEO-PROOF $1" console.log; }
fail() {
	echo "PROOF FAILED: $1" >&2
	exit 1
}
[ "$status" -ne 124 ] || fail "the VM ran into the time limit (the control did not fire the watchdog, or the guest hung)"
proof 'state enforced' || fail "the state with the rule is not \"enforced\""
proof 'denied yes' || fail "libvirtd's open of /dev/watchdog was not refused with the rule"
proof 'with-rule-still-up' || fail "the VM did not live on with the rule"
proof 'control-armed' || fail "the control did not run"
! proof 'control-still-up' || fail "without the rule the watchdog did not fire (the control proves nothing)"
echo "PROOF PASSED: with the rule libvirtd may not open the watchdog and the VM lives on; without it the same refresh fires it"
