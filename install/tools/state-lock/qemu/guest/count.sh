#!/bin/bash
# size of the state (run in the guest as root)
for d in /var/lib/neo /var/lib/docker /var/lib/libvirt /srv/stacks /home /etc/libvirt /var/lib/containerd; do
	[ -d "$d" ] || continue
	printf '%s files=%s size=%s\n' "$d" "$(find "$d" -xdev 2>/dev/null | wc -l)" "$(du -sh -x "$d" 2>/dev/null | cut -f1)"
done
ls -la /mnt/neo-staging 2>/dev/null | head -20
wc -l /mnt/neo-staging/manifest*.tsv 2>/dev/null
