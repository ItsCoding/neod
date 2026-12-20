#!/usr/bin/env bash
# Environment facts and the guest media the other probes use (Alpine virt ISO for the guest architecture, see lib.sh).
. "$(dirname "$0")/lib.sh"

item "00 environment"
step uname -m
echo "guest architecture: $arch, machine $machine, tpm $tpm_model, domain type $dtype, work dir $work"
step virsh version
step virsh nodeinfo
stepsh 'ls -l /dev/kvm; echo; cat /sys/kernel/security/lsm; echo; ls /sys/module/apparmor 2>&1 | head -2'
stepsh 'virsh capabilities | grep -A8 "<secmodel>"'
step systemctl is-active libvirtd
stepsh "qemu-system-$arch --version | head -1; swtpm --version; qemu-img --version | head -1"
stepsh 'virsh net-start default 2>&1; virsh net-list --all'

if ! command -v expect >/dev/null; then
	step apt-get update -qq
	step apt-get install -y -qq --no-install-recommends expect
fi

cd "$work" || exit 1
if [ ! -f alpine.iso ]; then
	note "fetching Alpine virt ISO ($iso_arch) and checking it against the published sha256"
	base=https://dl-cdn.alpinelinux.org/alpine/latest-stable/releases/$iso_arch
	iso="$(curl -fsSL "$base/" | grep -o "alpine-virt-[0-9.]*-$iso_arch\.iso\"" | head -1 | tr -d '"')"
	echo "iso=$iso"
	curl -fsSL -o alpine.iso "$base/$iso"
	want="$(curl -fsSL "$base/$iso.sha256" | cut -d' ' -f1)"
	echo "$want  alpine.iso" | sha256sum -c - || {
		rm -f alpine.iso
		exit 1
	}
fi
ls -l alpine.iso

item "00 unprivileged access: user user without and with group libvirt (the neo service user will be in libvirt)"
note "LIBVIRT_DEFAULT_URI is unset for this one so that libvirt's own default for a non-root user shows"
step runuser -u user -- env -u LIBVIRT_DEFAULT_URI virsh uri
step runuser -u user -- virsh -c qemu:///system list --all
# A user who is in the group already keeps the membership (a probe must not take it away from a real user).
if id -nG user | tr ' ' '\n' | grep -qx libvirt; then
	note "user is already in the group libvirt: the membership is left as it is"
else
	usermod -aG libvirt user
	step runuser -u user -- virsh -c qemu:///system list --all
	gpasswd -d user libvirt >/dev/null
fi
