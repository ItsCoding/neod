# shellcheck shell=bash disable=SC2034
# Stage 80: the unlock environment of the preboot disk encryption (docs/encrypted-state.md). The tools and the initramfs hook are installed on every
# host; without /etc/neo/preboot.conf (written when a host is encrypted: the system move or the in-place encryption) the hook ends at once and
# copies nothing. A plain host's initramfs images still get the three boot scripts when they are next rebuilt (mkinitramfs copies every script below
# /etc/initramfs-tools/scripts); each of them ends at once without the unlock environment.
#
# always   /usr/local/lib/neo/preboot (neo-preboot, lib.sh, common.sh, allow-list.txt), the link /usr/local/sbin/neo-preboot, the hook, the three boot
#          scripts and the post-update check in the initramfs-tools folders, and the units of the refresh
# with the config (an encrypted host), through install/preboot/ensure.sh (the one helper; `neo-preboot ensure-packages` runs it for a new root):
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
# the in-place encryption of a single-SSD host: the running system's half, the step record's reader/writer and the unlock environment's half
for pb_inplace in inplace-lib.sh inplace-journal.sh; do
	pb_put 0644 "$pb_src/$pb_inplace" "$pb_lib/$pb_inplace"
done
# the unlock environment's script: the hook copies it from here into an image that carries a step
pb_put 0755 "$pb_src/inplace-boot.sh" "$pb_lib/inplace-boot.sh"
# the background pass of the running system and its finish (neo-preboot-reencrypt.service)
pb_put 0755 "$pb_src/reencrypt-run.sh" "$pb_lib/reencrypt-run.sh"
pb_put 0644 "$pb_src/allow-list.txt" "$pb_lib/allow-list.txt"
pb_put 0644 "$HERE/tools/state-lock/common.sh" "$pb_lib/common.sh"
# what `neo-preboot ensure-packages` installs from (the system move runs it in the chroot of a new root): the helper, the dropbear options, the image settings
# and the kernel hook, kept next to the tool
pb_put 0644 "$pb_src/ensure.sh" "$pb_lib/ensure.sh"
pb_put 0644 "$pb_src/conf/dropbear.conf" "$pb_lib/conf/dropbear.conf"
pb_put 0644 "$pb_src/conf/initramfs.conf.d/neo-preboot.conf" "$pb_lib/conf/initramfs.conf.d/neo-preboot.conf"
pb_put 0755 "$pb_src/post-kernel/zzz-neo-preboot-pin" "$pb_lib/post-kernel/zzz-neo-preboot-pin"
install -d -m 0755 -o root -g root "$pb_root/usr/local/sbin"
ln -sfn /usr/local/lib/neo/preboot/neo-preboot "$pb_root/usr/local/sbin/neo-preboot"
# neo-unlock (recovery-kit, passwd, header-backup, conversion-check) works on a preboot host and is what the move and the runbook tell the owner to run. Stage 58 installs
# it only on a host with the old state lock, so a host without one (the NUC) would have had "command not found" after the move. Not part of the unlock image.
if ! cmp -s "$HERE/bin/neo-unlock" "$pb_root/usr/local/sbin/neo-unlock" 2>/dev/null; then
	install -m 0755 -o root -g root "$HERE/bin/neo-unlock" "$pb_root/usr/local/sbin/neo-unlock"
fi

pb_put 0755 "$pb_src/hooks/neo-preboot" "$pb_initramfs/hooks/neo-preboot"
for pb_phase in init-premount local-top init-bottom; do
	pb_put 0755 "$pb_src/scripts/$pb_phase/neo-preboot" "$pb_initramfs/scripts/$pb_phase/neo-preboot"
done
pb_put 0755 "$pb_src/post-update/neo-preboot-check" "$pb_root/etc/initramfs/post-update.d/neo-preboot-check"

pb_finish_unit=neo-preboot-inplace-finish.service
pb_finish_new=1
if cmp -s "$pb_src/units/$pb_finish_unit" "$pb_root$NEO_SYSTEMD_DIR/$pb_finish_unit" 2>/dev/null; then pb_finish_new=0; fi
pb_reenc_unit=neo-preboot-reencrypt.service
pb_reenc_new=1
if cmp -s "$pb_src/units/$pb_reenc_unit" "$pb_root$NEO_SYSTEMD_DIR/$pb_reenc_unit" 2>/dev/null; then pb_reenc_new=0; fi
for pb_unit in neo-preboot-refresh.service neo-preboot-refresh.path neo-preboot-refresh.timer "$pb_finish_unit" "$pb_reenc_unit"; do
	pb_put 0644 "$pb_src/units/$pb_unit" "$pb_root$NEO_SYSTEMD_DIR/$pb_unit"
done

if [ -f "$pb_root/etc/neo/preboot.conf" ]; then
	# an encrypted host: dropbear-initramfs, its options, the lean image setting and the kernel hook that pins GRUB after update-grub, all through the
	# one helper that the system move and the in-place encryption use too
	# shellcheck source=/dev/null
	. "$pb_src/ensure.sh"
	pb_ensure_encrypted_host "$pb_root" "$pb_src" || true
	[ "$PB_ENSURE_CHANGED" != 1 ] || pb_changed=1
	if [ "$pb_changed" = 1 ]; then systemctl daemon-reload; fi
	systemctl enable neo-preboot-refresh.path neo-preboot-refresh.timer >/dev/null
	systemctl start neo-preboot-refresh.path neo-preboot-refresh.timer >/dev/null || true
	log "preboot: the unlock environment is set up (encrypted host)"
else
	if [ "$pb_changed" = 1 ]; then systemctl daemon-reload; fi
	log "preboot: tools and the dormant initramfs hook installed (this host is not encrypted)"
fi
# the finish of the in-place /boot split: it does nothing without the step record on the ESP (ConditionPathExists in the unit)
if [ "$pb_finish_new" = 1 ]; then systemctl enable "$pb_finish_unit" >/dev/null; fi
# the background pass: skipped (ConditionPathExists) unless the unlock environment left /run/neo-preboot/resume.key
if [ "$pb_reenc_new" = 1 ]; then systemctl enable "$pb_reenc_unit" >/dev/null; fi
