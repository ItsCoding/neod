#!/bin/bash
# Waits until the machine secretvm has booted. A real machine of the owner has run for days; this one is CirrOS under QEMU's own emulation inside the guest
# (GitHub's runners have no nested KVM), restarted with every restore of a checkpoint, and it answers the ACPI shutdown of the cut-over only when it is up.
# The cut-over is right to refuse when a machine does not shut down in 120 s, so the scenario starts it when the machine has settled: no longer busy booting
# (its CPU time grows by less than 1 s over 20 s), at most 15 minutes. Prints CHECK INFO.
set -u
cpu() { virsh domstats --cpu-total secretvm 2>/dev/null | sed -n 's/^ *cpu\.time=//p'; }
virsh domstate secretvm 2>/dev/null | grep -q running || { echo "CHECK INFO wait-vm the VM secretvm does not run: $(virsh domstate secretvm 2>&1 | head -n 1)"; exit 0; }
start=$(date +%s)
a="$(cpu)"
while [ $(($(date +%s) - start)) -lt 900 ]; do
	sleep 20
	b="$(cpu)"
	if [ -n "$a" ] && [ -n "$b" ] && [ $((b - a)) -lt 1000000000 ]; then
		echo "CHECK INFO wait-vm secretvm is idle after $(($(date +%s) - start)) s"
		exit 0
	fi
	a="$b"
done
echo "CHECK INFO wait-vm secretvm still busy after 900 s"
