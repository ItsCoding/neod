#!/usr/bin/env bash
# Item 2: swtpm TPM 2.0 emulator device defined and started; interplay with snapshots; x86 q35 + OVMF + Secure Boot under TCG.
. "$(dirname "$0")/lib.sh"

tpm="<tpm model='$tpm_model'><backend type='emulator' version='2.0'/></tpm>"

item "02 $arch $machine + $tpm_model (swtpm 2.0)"
nuke s2tpm
rm -f "$work"/s2tpm.*
domxml s2tpm qcow2 "$tpm"
step virsh define "$work/s2tpm.xml"
step virsh dumpxml s2tpm --xpath '//tpm'
step virsh start s2tpm
sleep 4
step virsh domstate s2tpm
stepsh 'ps -eo pid,user,args | grep [s]wtpm'
stepsh 'ls -lR /var/lib/libvirt/swtpm/ | head -20; ls -l /run/libvirt/qemu/swtpm/ 2>&1 | head'
stepsh 'ps -eo args | grep [q]emu-system | tr " " "\n" | grep -E -A1 "tpm" | head -6'
stepsh 'virsh qemu-monitor-command s2tpm --hmp "info tpm"'
stepsh 'grep -i -E "swtpm|tpm" /var/log/libvirt/qemu/s2tpm.log | head'
if [ "$arch" = aarch64 ]; then
	note "tpm-tis-device is the QEMU device name on virt; libvirt's model name is tpm-tis (the command line above shows the mapping)"
	stepsh "sed \"s|model='tpm-tis'|model='tpm-tis-device'|\" $work/s2tpm.xml > $work/s2tpm.dev.xml; virsh define $work/s2tpm.dev.xml"
fi
note "snapshots of a running TPM domain"
step virsh snapshot-create-as s2tpm tI
step virsh snapshot-create-as s2tpm tE --disk-only --diskspec "vda,snapshot=external,file=$work/s2tpm.tE.qcow2"
step virsh snapshot-create-as s2tpm tM --memspec "file=$work/s2tpm.tM.mem,snapshot=external" --diskspec "vda,snapshot=external,file=$work/s2tpm.tM.qcow2" --diskspec "sda,snapshot=no"
step virsh destroy s2tpm
note "snapshots of a stopped TPM domain"
step virsh snapshot-create-as s2tpm tS
step virsh snapshot-create-as s2tpm tSE --disk-only --diskspec "vda,snapshot=external,file=$work/s2tpm.tSE.qcow2"
step virsh snapshot-list s2tpm
step virsh snapshot-revert s2tpm tS
note "TPM state survives stop/start"
stepsh 'ls -l /var/lib/libvirt/swtpm/*/tpm2/ 2>&1'
note "undefine of a domain that still has snapshots: both are refused, so the domain and its swtpm directory are still there afterwards (this does NOT show what undefine does to the TPM state, see below)"
step virsh undefine s2tpm
step virsh undefine s2tpm --snapshots-metadata
stepsh 'virsh list --all --name; ls /var/lib/libvirt/swtpm/ 2>&1'
nuke s2tpm
stepsh 'ls /var/lib/libvirt/swtpm/ /var/lib/libvirt/qemu/nvram/ 2>&1'

# tpmdom NAME UUID: TPM domain with a fixed uuid (the swtpm state directory is named after it), started once so that the TPM state exists, then stopped, with one stopped internal snapshot.
tpmdom() {
	nuke "$1"
	rm -f "$work/$1".*
	domxml "$1" qcow2 "$tpm"
	sed -i "s|<name>$1</name>|<name>$1</name>\n\t<uuid>$2</uuid>|" "$work/$1.xml"
	virsh define "$work/$1.xml" >/dev/null
	virsh start "$1" >/dev/null
	sleep 4
	virsh destroy "$1" >/dev/null
	virsh snapshot-create-as "$1" snapS >/dev/null
}

item "02 undefine flags and the TPM / NVRAM state (stopped domain with one internal snapshot, so --snapshots-metadata is needed)"
u1=11111111-2222-3333-4444-555555555501
u2=11111111-2222-3333-4444-555555555502
note "U1: undefine --nvram --snapshots-metadata, without --tpm and without --keep-tpm: is the swtpm state kept?"
tpmdom s2u1 $u1
stepsh "ls -l --time-style=full-iso /var/lib/libvirt/swtpm/$u1/tpm2/; ls -l /var/lib/libvirt/qemu/nvram/s2u1_VARS.qcow2"
step virsh undefine s2u1 --nvram --snapshots-metadata
stepsh "ls -l /var/lib/libvirt/swtpm/ /var/lib/libvirt/qemu/nvram/ 2>&1"
note "U2: undefine --nvram --snapshots-metadata --keep-tpm, then define the same XML again and start it (does the vTPM survive undefine + define?)"
tpmdom s2u2 $u2
virsh dumpxml s2u2 --inactive >"$work/s2u2.keep.xml"
stepsh "ls -l --time-style=full-iso /var/lib/libvirt/swtpm/$u2/tpm2/"
step virsh undefine s2u2 --nvram --snapshots-metadata --keep-tpm
stepsh "ls -l --time-style=full-iso /var/lib/libvirt/swtpm/$u2/tpm2/ 2>&1; ls /var/lib/libvirt/qemu/nvram/ 2>&1"
step virsh define "$work/s2u2.keep.xml"
step virsh start s2u2
sleep 4
step virsh domstate s2u2
stepsh "ls -l --time-style=full-iso /var/lib/libvirt/swtpm/$u2/tpm2/"
step virsh destroy s2u2
note "U3: undefine --keep-nvram --keep-tpm (the re-defined domain has no snapshots any more): NVRAM file and TPM state are kept, define + start again reuses them"
step virsh undefine s2u2 --keep-nvram --keep-tpm
stepsh "ls -l --time-style=full-iso /var/lib/libvirt/qemu/nvram/s2u2_VARS.qcow2 /var/lib/libvirt/swtpm/$u2/tpm2/ 2>&1"
step virsh define "$work/s2u2.keep.xml"
step virsh start s2u2
sleep 4
step virsh domstate s2u2
stepsh "ls -l --time-style=full-iso /var/lib/libvirt/qemu/nvram/s2u2_VARS.qcow2"
step virsh destroy s2u2
note "U4: undefine --nvram --tpm removes both"
step virsh undefine s2u2 --nvram --tpm
stepsh "ls /var/lib/libvirt/swtpm/ /var/lib/libvirt/qemu/nvram/ 2>&1"
nuke s2u1 s2u2

# x86 NAME OS-ATTRS OS-XML: q35 domain without disks, UEFI, smm and a tpm-crb; define, start (TCG), stop. No snapshot is taken (there is no disk).
x86() {
	local name=$1 osattr=$2 osxml=$3
	nuke "$name"
	cat >"$work/$name.xml" <<XML
<domain type='qemu'>
	<name>$name</name>
	<memory unit='MiB'>512</memory>
	<vcpu>1</vcpu>
	<os $osattr>
		<type arch='x86_64' machine='q35'>hvm</type>
		$osxml
	</os>
	<features><acpi/><apic/><smm state='on'/></features>
	<cpu mode='custom' match='exact'><model>qemu64</model></cpu>
	<devices>
		<video><model type='virtio'/></video>
		<tpm model='tpm-crb'><backend type='emulator' version='2.0'/></tpm>
	</devices>
</domain>
XML
	step virsh define "$work/$name.xml"
	step virsh dumpxml "$name" --xpath '//os'
	step virsh start "$name"
	sleep 4
	step virsh domstate "$name"
	step virsh destroy "$name"
	nuke "$name"
}

item "02 x86_64 q35 with tpm-crb (TCG here, boot not needed): firmware selection x NVRAM format"
qemu-img convert -f raw -O qcow2 /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$work/OVMF_VARS_4M.ms.qcow2"
note "A: firmware=efi with no firmware features (libvirt picks the first matching descriptor)"
x86 s2xa "firmware='efi'" ""
note "A2: firmware=efi, secure-boot disabled"
x86 s2xa2 "firmware='efi'" "<firmware><feature enabled='no' name='secure-boot'/></firmware>"
note "B: firmware=efi, secure-boot + enrolled-keys, raw nvram"
x86 s2xb "firmware='efi'" "<firmware><feature enabled='yes' name='secure-boot'/><feature enabled='yes' name='enrolled-keys'/></firmware>"
note "C: firmware=efi, nvram format=qcow2 (descriptor template is raw)"
x86 s2xc "firmware='efi'" "<nvram format='qcow2'/>"
note "D: explicit secure loader + pre-converted qcow2 template, nvram format=qcow2"
x86 s2xd "" "<loader readonly='yes' secure='yes' type='pflash' format='raw'>/usr/share/OVMF/OVMF_CODE_4M.ms.fd</loader>
		<nvram template='$work/OVMF_VARS_4M.ms.qcow2' templateFormat='qcow2' format='qcow2'>/var/lib/libvirt/qemu/nvram/s2xd_VARS.qcow2</nvram>"
