#!/bin/bash
# E4 (harness only): an initramfs hook that gives the unlock environment /etc/hosts with the test control server's name (the runner's loopback seen from QEMU as 10.0.2.2).
# On the NUC the control plane is a public name that the unlock environment resolves through the house DNS; the test control server has no such name. The hook is not part of
# the product: it is why this proof says "headscale", not "Tailscale".
set -euo pipefail
cat >/etc/initramfs-tools/hooks/zz-m5-test-hosts <<'EOT'
#!/bin/sh
PREREQ=""
prereqs() { echo "$PREREQ"; }
case "$1" in prereqs) prereqs; exit 0 ;; esac
mkdir -p "${DESTDIR}/etc"
echo "10.0.2.2 neo-headscale" >>"${DESTDIR}/etc/hosts"
EOT
chmod 0755 /etc/initramfs-tools/hooks/zz-m5-test-hosts
echo "hook written"
