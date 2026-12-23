#!/bin/bash
# E7 (and the plain items): plants a known token where the owner's private data lives, BEFORE `copy`: in a Docker volume of a stack, in the login user's home,
# in /var/lib/neo, in a raw VM disk image (a file in the libvirt images folder), and in a deleted file (its blocks stay behind). Run in the guest as root.
#   plant-canary.sh ITEM [TOKEN]       default NEOCANARYM5SECRET (letters and digits only, so grep -F and a name need no escaping)
# The token is written to /var/lib/neo-move-canary.txt's list of places (the file itself carries no token) so that name-scan.sh knows what to count.
set -u
token="${2:-NEOCANARYM5SECRET}"
n=0
plant() { # path
	mkdir -p "$(dirname "$1")"
	printf 'x %s-%s y\n' "$token" "$2" >"$1"
	n=$((n + 1))
}
# a stack volume (Docker owns the path; busybox writes into it)
if docker volume inspect secretstack_data >/dev/null 2>&1; then
	docker run --rm --network none -v secretstack_data:/d busybox:1.37 sh -c "printf 'x $token-volume y\n' > /d/canary.txt" && n=$((n + 1))
else
	fail canary "the volume secretstack_data does not exist: plant-canary.sh needs the provisioned stacks"
fi
plant /home/user/neo-canary-home.txt home
chown user:user /home/user/neo-canary-home.txt
plant /var/lib/neo/canary-state.txt state
# a raw VM disk: 8 MiB of zeros with the token in the middle (the libvirt images folder is what a VM disk lives in)
if [ -d /var/lib/libvirt/images ]; then
	img=/var/lib/libvirt/images/neo-vms/canary-vmdisk.img
	mkdir -p "$(dirname "$img")"
	dd if=/dev/zero of="$img" bs=1M count=8 2>/dev/null
	printf 'x %s-vmdisk y' "$token" | dd of="$img" bs=1 seek=4194304 conv=notrunc 2>/dev/null
	n=$((n + 1))
fi
# a file that is deleted again: its blocks stay on the old disk, and must not reach the new one by any path
plant /var/lib/neo/canary-deleted.txt deleted
sync
rm -f /var/lib/neo/canary-deleted.txt
sync
pass canary "plant-canary: $n places carry $token (volume, home, /var/lib/neo, VM disk image; one more was deleted again)"
