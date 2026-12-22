#!/usr/bin/env bash
# CI only: run once after up.sh on a GitHub-hosted runner, before the real-host tests. Prints what the runner gave the
# dev target and removes the two differences to a developer's machine that would make tests fail for reasons that are not bugs:
#   - /dev/kvm: the tests are written for TCG (install --allow-tcg, "KVM is not available", NEO_VM_ACCEL=tcg). A privileged
#     container sees the runner's /dev/kvm when there is one (the arm64 runners have none), so it is removed inside the target.
#   - AppArmor: on an Ubuntu runner the kernel has AppArmor, which a container cannot load profiles into, and libvirt would
#     try. The target's libvirt gets security_driver = "none", as on a Docker Desktop kernel (which has no AppArmor).
#   - mount propagation: / of the target is made shared (a real host's systemd does; several NAS tests rely on it).
#   - kernel modules: br_netfilter, nf_conntrack and nfsd are loaded on the runner (the target cannot load modules itself), as
#     they are built in on a Docker Desktop kernel. In CI the script FAILS when the target still lacks nfsd, the NFS client or
#     /proc/sys/net/bridge afterwards (tests/integration-real/nfs-server.ts fails too with NEO_REQUIRE_NFS=1, which the workflow sets).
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

# Mount propagation. A real host's systemd makes / shared, so a mount neo-helper makes in its sandbox reaches neod. In the
# container / is private until something says otherwise, and several NAS tests rely on an earlier test file having done so
# (the install's verify.sh warns "the root mount is not shared"). Done once here for the whole run.
in_target mount --make-rshared /

# Kernel modules. The target shares the runner's kernel but has no /lib/modules, so nothing inside it can load a module. A Docker
# Desktop kernel has br_netfilter built in; an Ubuntu runner kernel has it as a module that nobody has loaded, and verify.sh then
# fails "netflows: br_netfilter is there now" and the two bridge-nf-call sysctls at every install. Load it (and nf_conntrack,
# which the flows view reads) on the runner, and nfsd for the NFS tests (which skip themselves with a reason on a developer's machine; in CI a missing module fails the job, see below).
# Only on a CI runner: the script must not load modules on a developer's Linux host.
if [ "${CI:-}" = true ] && [ "$(uname -s)" = Linux ]; then
	for module in br_netfilter nf_conntrack nfsd nfs nfsv4; do
		sudo modprobe "$module" 2>&1 | sed "s/^/modprobe $module: /" || true
	done
fi
missing=0
if in_target test -d /proc/sys/net/bridge; then
	echo "br_netfilter: /proc/sys/net/bridge is there in the target"
else
	echo "br_netfilter: /proc/sys/net/bridge is missing in the target (verify.sh will fail the bridge checks)"
	missing=1
fi
if in_target grep -qw nfsd /proc/filesystems && in_target grep -qw nfs /proc/filesystems; then
	echo "NFS: the kernel has nfsd and the NFS client"
else
	echo "NFS: the kernel lacks nfsd or the NFS client"
	missing=1
fi
# On a CI runner a missing module must turn the job red: about a dozen suites need NFS and the network ones need the bridge, and
# they would otherwise skip themselves and report green. On a developer's machine the tests skip with their reason.
if [ "$missing" -eq 1 ] && [ "${CI:-}" = true ]; then
	echo "ci-prepare: this runner cannot give the target a kernel module the tests need (see above); failing the job." >&2
	exit 1
fi
