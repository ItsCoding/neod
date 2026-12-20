#!/usr/bin/env bash
# Helpers for the libvirt spike probes. Runs inside the dev target container. Sourced by the NN-*.sh probes.
# step prints the command, its output and its exit status and never aborts the probe.

export LIBVIRT_DEFAULT_URI=qemu:///system
# NEO_SPIKE_ARCH (aarch64|x86_64, default: uname -m) picks the guest architecture. Forcing the foreign one on a TCG host only
# proves that the domain XML defines and starts (and that the transcript format is the same); it is slow and not a KVM result.
# NEO_SPIKE_WORK: scratch directory (use a different one per guest architecture, the Alpine ISO is architecture specific).
arch="${NEO_SPIKE_ARCH:-$(uname -m)}"
work="${NEO_SPIKE_WORK:-/var/lib/neo-spike}"
mkdir -p "$work"

item() { printf '\n\n######## %s\n' "$*"; }
note() { printf '\n-- %s\n' "$*"; }

step() {
	printf '\n$ %s\n' "$*"
	"$@" 2>&1
	local rc=$?
	printf '[exit %s]\n' "$rc"
	return 0
}

# Same as step but the command is a shell string (pipes, redirects).
stepsh() {
	printf '\n$ %s\n' "$1"
	bash -c "$1" 2>&1
	local rc=$?
	printf '[exit %s]\n' "$rc"
	return 0
}

# Removes a domain and its snapshots, quietly.
nuke() {
	local d
	for d in "$@"; do
		virsh destroy "$d" >/dev/null 2>&1 || true
		virsh snapshot-list "$d" --name 2>/dev/null | while read -r s; do
			[ -n "$s" ] && virsh snapshot-delete "$d" "$s" --metadata >/dev/null 2>&1
		done
		virsh undefine "$d" --nvram --managed-save --checkpoints-metadata --snapshots-metadata >/dev/null 2>&1 || true
	done
}

# Per-architecture domain pieces. The x86_64 branch uses the firmware of the installed ovmf package (Debian 13: OVMF_CODE_4M.fd is the
# non-secure-boot code file, the stock VARS template is raw). The KVM branch (domain type kvm, host CPU) is untested: no /dev/kvm here.
case "$arch" in
aarch64)
	code=/usr/share/AAVMF/AAVMF_CODE.no-secboot.fd
	vars=/usr/share/AAVMF/AAVMF_VARS.fd
	machine=virt
	tpm_model=tpm-tis
	iso_arch=aarch64
	features="<gic version='3'/>"
	tcg_cpu="<cpu mode='custom' match='exact'><model>max</model></cpu>"
	;;
x86_64)
	code=/usr/share/OVMF/OVMF_CODE_4M.fd
	vars=/usr/share/OVMF/OVMF_VARS_4M.fd
	machine=q35
	tpm_model=tpm-crb
	iso_arch=x86_64
	features="<acpi/><apic/>"
	tcg_cpu="<cpu mode='custom' match='exact'><model>qemu64</model></cpu>"
	;;
*)
	echo "unsupported architecture $arch" >&2
	exit 1
	;;
esac
if [ -c /dev/kvm ] && [ "$arch" = "$(uname -m)" ]; then
	dtype=kvm
	cpu="<cpu mode='host-passthrough'/>"
	[ "$arch" = aarch64 ] && features="<gic version='host'/>"
else
	dtype=qemu
	cpu=$tcg_cpu
fi
vars_qcow2=$work/VARS_template.qcow2

# domxml NAME [NVRAM_FORMAT] [EXTRA_DEVICES_XML] [GRAPHICS_XML]: UEFI domain (aarch64 virt or x86_64 q35; TCG unless KVM is usable) with a qcow2 disk and the Alpine ISO.
# Writes $work/NAME.xml and creates $work/NAME.qcow2 (64M) if missing. NVRAM_FORMAT raw|qcow2, "none" for no UEFI.
domxml() {
	local name=$1 nvfmt=${2:-raw} extra=${3:-} gfx=${4:-"<graphics type='vnc' autoport='yes' listen='127.0.0.1'/>"}
	[ -f "$work/$name.qcow2" ] || qemu-img create -q -f qcow2 "$work/$name.qcow2" 64M
	local tpl=$vars
	if [ "$nvfmt" = qcow2 ]; then
		tpl=$vars_qcow2
		[ -f "$tpl" ] || qemu-img convert -f raw -O qcow2 "$vars" "$tpl"
	fi
	local osxml
	if [ "$nvfmt" = none ]; then
		osxml="<type arch='$arch' machine='$machine'>hvm</type>"
	else
		osxml="<type arch='$arch' machine='$machine'>hvm</type>
		<loader readonly='yes' type='pflash'>$code</loader>
		<nvram template='$tpl' templateFormat='$nvfmt' format='$nvfmt'>/var/lib/libvirt/qemu/nvram/${name}_VARS.$nvfmt</nvram>"
	fi
	cat >"$work/$name.xml" <<XML
<domain type='$dtype'>
	<name>$name</name>
	<memory unit='MiB'>512</memory>
	<vcpu>2</vcpu>
	<os>
		$osxml
		<boot dev='cdrom'/>
	</os>
	<features>$features</features>
	$cpu
	<clock offset='utc'/>
	<devices>
		<disk type='file' device='disk'>
			<driver name='qemu' type='qcow2'/>
			<source file='$work/$name.qcow2'/>
			<target dev='vda' bus='virtio'/>
		</disk>
		<controller type='scsi' model='virtio-scsi'/>
		<disk type='file' device='cdrom'>
			<driver name='qemu' type='raw'/>
			<source file='$work/alpine.iso'/>
			<target dev='sda' bus='scsi'/>
			<readonly/>
		</disk>
		<serial type='pty'/>
		<console type='pty'><target type='serial'/></console>
		<video><model type='virtio'/></video>
		$gfx
		$extra
	</devices>
</domain>
XML
}

# bootguest NAME: Alpine live ISO on the default NAT network with a guest-agent channel, balloon stats and a serial console; starts it.
bootguest() {
	local name=$1
	nuke "$name"
	rm -f "$work/$name".*
	domxml "$name" qcow2 "<interface type='network'><source network='default'/><model type='virtio'/></interface>
		<channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'/></channel>
		<memballoon model='virtio'><stats period='2'/></memballoon>"
	virsh define "$work/$name.xml" >/dev/null
	virsh start "$name"
}

# gsh DOMAIN CMD...: runs commands in the Alpine guest over the serial console (waits up to 300s for the login prompt), ANSI codes stripped.
gsh() {
	local d=$1
	shift
	expect "$(dirname "${BASH_SOURCE[0]}")/guest.exp" "$d" 300 "$@" 2>&1 | perl -pe 's/\e\[[0-9;?=]*[A-Za-z]//g; s/\r//g'
}
