#!/usr/bin/env bash
# Runs as root inside a throwaway Debian 13 VM (cloud-init), never on a real host: proves that stage 65's AppArmor rule stops libvirtd
# from opening a host watchdog that a disk image's header names (review m-5 / I-A). The VM has an emulated i6300esb watchdog, and QEMU
# powers it off when that watchdog fires. Every finding is a line "NEO-PROOF <word> ..." on the serial console; run.sh reads them.
#   1. with the rule (the stage's own block, run as the installer runs it): the state is "enforced", a pool refresh of a volume whose
#      qcow2 header names /dev/watchdog is denied in the kernel log, and the VM is still up 100 s later;
#   2. control, without the rule: the same refresh arms the watchdog and the VM is powered off before "control-still-up" is printed.
set -u
NEO=/root/neo
say() { printf 'NEO-PROOF %s\n' "$*" >/dev/ttyS0; }

export DEBIAN_FRONTEND=noninteractive
say start "$(uname -r)" "apparmor-module=$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null || echo none)"
apt-get update -qq >/dev/null 2>&1 || say apt-update-failed
# what stage 65 installs on a Debian host, and apparmor (on a standard Debian 13 install it is there already)
apt-get install -y -qq --no-install-recommends libvirt-daemon-system libvirt-clients qemu-utils apparmor strace >/dev/null 2>&1 ||
	{ say apt-install-failed; exit 1; }
systemctl start apparmor.service || true
systemctl restart libvirtd.service
say watchdog-device /dev/watchdog*

# ---- 1. the stage's block, as the installer runs it (lib.sh sourced, the block cut out of stage 65) ----
# shellcheck source=../../install/lib.sh
. "$NEO/lib.sh"
# shellcheck disable=SC2034 # the stage's block sets it
virt_changed=0
eval "$(sed -n '/^# ---- libvirtd opens no host watchdog/,/^# ---- the default NAT network/p' "$NEO/65-virtualization.sh")" 2>"$NEO/stage.err"
say stage-warnings "$(tr '\n' ' ' <"$NEO/stage.err")"
say state "$(libvirtd_watchdog_state)"
say libvirtd-confinement "$(cat "/proc/$(pidof libvirtd)/attr/current" 2>/dev/null)"

mkdir -p /var/lib/neo-proof
virsh -q pool-define-as proof dir --target /var/lib/neo-proof >/dev/null
virsh -q pool-start proof >/dev/null
# a raw volume whose first block is a qcow2 header that names the watchdog (what a guest or box 1 can write); -u: qemu-img itself
# does not open the backing file
qemu-img create -q -f qcow2 -u -b /dev/watchdog -F raw /var/lib/neo-proof/evil.img 1G

# what libvirtd's open of the device returns (a `deny` rule is not logged by AppArmor, so strace shows it)
refresh() {
	: >"$NEO/strace.log"
	strace -f -qq -e trace=openat -o "$NEO/strace.log" -p "$(pidof libvirtd)" &
	local tracer=$!
	sleep 2
	virsh -q pool-refresh proof >/dev/null 2>&1
	virsh -q vol-dumpxml --pool proof evil.img >/dev/null 2>&1
	sleep 2
	kill "$tracer" 2>/dev/null
	wait "$tracer" 2>/dev/null
	grep '"/dev/watchdog"' "$NEO/strace.log" | head -n 3 | while read -r line; do say "$1-open" "$line"; done
}
refresh with-rule
if grep '"/dev/watchdog"' "$NEO/strace.log" | grep -q 'EACCES'; then say denied yes; else say denied no; fi
dmesg | grep -i -E 'watchdog|i6300' | tail -n 5 | while read -r line; do say kernel "$line"; done
sleep 100
say with-rule-still-up

# ---- 2. control: without the rule the same refresh arms the watchdog ----
sed -i '\|deny /dev/watchdog\* rw,|d' /etc/apparmor.d/local/usr.sbin.libvirtd
apparmor_parser -r /etc/apparmor.d/usr.sbin.libvirtd
say state-without-rule "$(libvirtd_watchdog_state)"
refresh control
dmesg | grep -i -E 'watchdog|i6300' | tail -n 3 | while read -r line; do say kernel "$line"; done
say control-armed
sleep 150
say control-still-up
poweroff
