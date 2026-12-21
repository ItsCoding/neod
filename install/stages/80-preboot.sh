# shellcheck shell=bash disable=SC2034
# Stage 80: the unlock environment of the preboot disk encryption (docs/encrypted-state.md). The tools and the initramfs hook are installed on every
# host; without /etc/neo/preboot.conf (written when a host is encrypted: the system move or the in-place encryption) the hook ends at once and
# copies nothing, so a plain host's initramfs images are exactly what they were.
#
# always   /usr/local/lib/neo/preboot (neo-preboot, lib.sh, common.sh, allow-list.txt), the link /usr/local/sbin/neo-preboot, the hook, the three boot
#          scripts and the post-update check in the initramfs-tools folders, and the units of the refresh
# with the config (an encrypted host):
#          dropbear-initramfs (apt) with its options file, the lean image setting (MODULES=dep), the kernel hook that pins GRUB after
#          update-grub (/etc/kernel/{postinst,postrm}.d/zzz-neo-preboot-pin), and the refresh path and timer enabled
# not on a plain host: dropbear-initramfs. Its hook has no off switch (measured on Debian 13: it adds dropbear, host keys and a passwd to every image
# as soon as the package is there), so installing it would change the images of a host that is not encrypted.
#
# The images are not rebuilt here. A release switch is followed by `neo-preboot refresh --now` in install/update/run.sh once neod answers with the new
# version (an image built from a release that then fails its health gate would carry a program that was never proven); the path and timer units pick
# up everything else.

pb_root=""
if [ "${NEO_CONV_TESTING:-}" = 1 ]; then pb_root="${NEO_PREBOOT_ROOT:-}"; fi
pb_lib="$pb_root/usr/local/lib/neo/preboot"
pb_src="$HERE/preboot"
pb_initramfs="$pb_root/etc/initramfs-tools"
pb_changed=0

# pb_put <mode> <source> <destination>: installs the file when it differs
pb_put() {
	if ! cmp -s "$2" "$3" 2>/dev/null; then
		install -d -m 0755 -o root -g root "$(dirname "$3")"
		install -m "$1" -o root -g root "$2" "$3"
		pb_changed=1
	fi
}

pb_put 0755 "$pb_src/neo-preboot" "$pb_lib/neo-preboot"
pb_put 0644 "$pb_src/lib.sh" "$pb_lib/lib.sh"
pb_put 0644 "$pb_src/allow-list.txt" "$pb_lib/allow-list.txt"
pb_put 0644 "$HERE/tools/state-lock/common.sh" "$pb_lib/common.sh"
install -d -m 0755 -o root -g root "$pb_root/usr/local/sbin"
ln -sfn /usr/local/lib/neo/preboot/neo-preboot "$pb_root/usr/local/sbin/neo-preboot"

pb_put 0755 "$pb_src/hooks/neo-preboot" "$pb_initramfs/hooks/neo-preboot"
for pb_phase in init-premount local-top init-bottom; do
	pb_put 0755 "$pb_src/scripts/$pb_phase/neo-preboot" "$pb_initramfs/scripts/$pb_phase/neo-preboot"
done
pb_put 0755 "$pb_src/post-update/neo-preboot-check" "$pb_root/etc/initramfs/post-update.d/neo-preboot-check"

for pb_unit in neo-preboot-refresh.service neo-preboot-refresh.path neo-preboot-refresh.timer; do
	pb_put 0644 "$pb_src/units/$pb_unit" "$pb_root$NEO_SYSTEMD_DIR/$pb_unit"
done

if [ -f "$pb_root/etc/neo/preboot.conf" ]; then
	# an encrypted host: the options of the unlock environment's ssh and the lean image
	pb_put 0644 "$pb_src/conf/initramfs.conf.d/neo-preboot.conf" "$pb_initramfs/conf.d/neo-preboot.conf"
	if ! dpkg-query -W -f='${Status}' dropbear-initramfs 2>/dev/null | grep -q 'install ok installed'; then
		log "preboot: installing dropbear-initramfs (the unlock environment's ssh)"
		if ! { DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends dropbear-initramfs; }; then
			warn "preboot: dropbear-initramfs could not be installed; the next initramfs build refuses to go on without it, so the previous image is kept (apt-get install dropbear-initramfs)"
		fi
	fi
	pb_put 0644 "$pb_src/conf/dropbear.conf" "$pb_root/etc/dropbear/initramfs/dropbear.conf"
	# the pin after update-grub (zz-update-grub sorts before zzz-): a new kernel's GRUB entry exists only then
	for pb_kdir in postinst.d postrm.d; do
		pb_put 0755 "$pb_src/post-kernel/zzz-neo-preboot-pin" "$pb_root/etc/kernel/$pb_kdir/zzz-neo-preboot-pin"
	done
	if [ "$pb_changed" = 1 ]; then systemctl daemon-reload; fi
	systemctl enable neo-preboot-refresh.path neo-preboot-refresh.timer >/dev/null
	systemctl start neo-preboot-refresh.path neo-preboot-refresh.timer >/dev/null || true
	log "preboot: the unlock environment is set up (encrypted host)"
else
	if [ "$pb_changed" = 1 ]; then systemctl daemon-reload; fi
	log "preboot: tools and the dormant initramfs hook installed (this host is not encrypted)"
fi
