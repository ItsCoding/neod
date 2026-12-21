#!/usr/bin/env bash
# CI only: run once after up.sh on a GitHub-hosted runner, before the real-host tests. Prints what the runner gave the
# dev target and removes the two differences to a developer's machine that would make tests fail for reasons that are not bugs:
#   - /dev/kvm: the tests are written for TCG (install --allow-tcg, "KVM is not available", NEO_VM_ACCEL=tcg). A privileged
#     container sees the runner's /dev/kvm when there is one (the arm64 runners have none), so it is removed inside the target.
#   - AppArmor: on an Ubuntu runner the kernel has AppArmor, which a container cannot load profiles into, and libvirt would
#     try. The target's libvirt gets security_driver = "none", as on a Docker Desktop kernel (which has no AppArmor).
# Usage: ci-prepare.sh   (container name: NEO_DEV_TARGET_NAME, default neo-dev-target)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
. "$here/env.sh"
container="$NEO_DEV_TARGET_NAME"
in_target() { docker exec "$container" "$@"; }

echo "== runner"
uname -a
df -h / | tail -n 1
echo "cgroup: $(stat -fc %T /sys/fs/cgroup 2>/dev/null || echo unknown)"
echo "== target $container: $(in_target uname -m), systemd $(in_target systemctl is-system-running || true)"

if in_target test -c /dev/kvm; then
	in_target rm -f /dev/kvm
	echo "KVM: the runner has /dev/kvm; removed it inside the target (the tests are written for TCG)"
else
	echo "KVM: none (QEMU runs under TCG, as in the tests' own assumption)"
fi

if in_target test -e /sys/kernel/security/apparmor/profiles; then
	in_target sh -c 'printf "%s\n" "security_driver = \"none\"" >> /etc/libvirt/qemu.conf'
	in_target systemctl try-restart libvirtd.service || true
	echo "AppArmor: the runner kernel has it; libvirt in the target set to security_driver = none"
else
	echo "AppArmor: not visible in the target; libvirt unchanged"
fi

# The NFS tests skip themselves with a reason when the kernel has no nfsd; the runner's kernel may load it on request.
if [ "$(uname -s)" = Linux ] && ! grep -qw nfsd /proc/filesystems 2>/dev/null; then
	sudo modprobe nfsd 2>&1 | sed 's/^/modprobe nfsd: /' || true
fi
if in_target grep -qw nfsd /proc/filesystems; then echo "NFS: the kernel has nfsd and the NFS client"; else echo "NFS: no nfsd in this kernel, the NFS tests skip with that reason"; fi
