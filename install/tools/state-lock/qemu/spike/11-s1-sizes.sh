#!/bin/bash
# Spike S1: image sizes of the unlock environment (MODULES=most|dep, with/without node, tailscale), measured on the running guest with real mkinitramfs.
# Needs 10-proto-install.sh to have run (hook + files). Builds into /var/tmp/s1-*.img (never touches /boot).
set -euo pipefail
kver="$(uname -r)"
build() { # label  env...
	local label="$1" out="/var/tmp/s1-$1.img"
	shift
	rm -f "$out"
	local t0 t1
	t0=$(date +%s)
	env "$@" mkinitramfs -o "$out" "$kver" 2>/var/tmp/s1-$label.err
	t1=$(date +%s)
	local sz raw
	sz=$(stat -c %s "$out")
	# the image = early cpio (microcode, uncompressed) + one zstd-compressed cpio: unpack to count the raw bytes
	raw=$(unmkinitramfs -v "$out" /var/tmp/s1-x 2>/dev/null | wc -l)
	rm -rf /var/tmp/s1-x
	info S1 "$label: image $((sz / 1024 / 1024)) MiB ($sz B), mkinitramfs ${t1}-${t0}=$((t1 - t0)) s, $raw entries"
}
# mkinitramfs reads MODULES from initramfs.conf; to vary it we use a conf dir copy
mkdir -p /var/tmp/s1-conf
for m in most dep; do
	cp -r /etc/initramfs-tools/. "/var/tmp/s1-conf-$m/" 2>/dev/null || { mkdir -p "/var/tmp/s1-conf-$m"; cp -r /etc/initramfs-tools/. "/var/tmp/s1-conf-$m/"; }
	sed -i '/^MODULES=/d' "/var/tmp/s1-conf-$m/initramfs.conf"
	echo "MODULES=$m" >>"/var/tmp/s1-conf-$m/initramfs.conf"
done
img() { # label confdir
	local label="$1" conf="$2" out="/var/tmp/s1-$1.img" t0 t1 sz
	rm -f "$out"
	t0=$(date +%s)
	mkinitramfs -d "$conf" -o "$out" "$kver" 2>"/var/tmp/s1-$label.err" || { info S1 "$label: mkinitramfs FAILED: $(tail -3 "/var/tmp/s1-$label.err" | tr '\n' '|')"; return; }
	t1=$(date +%s)
	sz=$(stat -c %s "$out")
	info S1 "$label: image $((sz / 1024 / 1024)) MiB ($sz B), build $((t1 - t0)) s"
}
# 1. the plain host (hook dormant: no /etc/neo/preboot.conf): the baseline
mv /etc/neo/preboot.conf /etc/neo/preboot.conf.off
img base-most /var/tmp/s1-conf-most
img base-dep /var/tmp/s1-conf-dep
mv /etc/neo/preboot.conf.off /etc/neo/preboot.conf
# 2. with the unlock environment (node + tailscale + dnsmasq + cryptsetup + CA)
img full-most /var/tmp/s1-conf-most
img full-dep /var/tmp/s1-conf-dep
# 3. attribution (MODULES=most): without node
sed -i 's/^WITH_NODE=.*/WITH_NODE=0/' /etc/neo/preboot/spike.env
img nonode-most /var/tmp/s1-conf-most
sed -i 's/^WITH_NODE=.*/WITH_NODE=1/' /etc/neo/preboot/spike.env
# what is big in the full image
unmkinitramfs /var/tmp/s1-full-most.img /var/tmp/s1-x
ls /var/tmp/s1-x
main="/var/tmp/s1-x/main"
[ -d "$main" ] || main=/var/tmp/s1-x
info S1 "uncompressed main cpio: $(du -sm "$main" | awk '{ print $1 }') MiB; node $(du -m "$main/neo-preboot/bin/node" | awk '{ print $1 }') MiB; usr/lib/modules $(du -sm "$main/usr/lib/modules" | awk '{ print $1 }') MiB"
du -m "$main"/usr/sbin/tailscaled "$main"/usr/bin/tailscale "$main"/usr/sbin/dnsmasq "$main"/usr/sbin/cryptsetup 2>&1
du -sm "$main"/usr/lib/x86_64-linux-gnu 2>&1
find "$main" -type f -size +3M -printf '%s %p\n' | sort -rn | head -12
rm -rf /var/tmp/s1-x
