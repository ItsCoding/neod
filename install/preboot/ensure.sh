#!/usr/bin/env bash
# shellcheck disable=SC2034
# The ONE place that makes a host ready for the unlock environment's first image build: the package dropbear-initramfs, its options, the image
# settings (the lean image) and the kernel hooks that pin GRUB after update-grub. Sourced by stage 80 (a host that already has /etc/neo/preboot.conf),
# by `neo-preboot ensure-packages` (run inside the chroot of a new root by the system move, and by the in-place encryption), never copied into those tasks.
#
#   pb_ensure_encrypted_host <root prefix> <source dir> [offline-first]
#
# `offline-first` (the system move, whose package files were downloaded before its downtime): the package is installed from the files in apt's cache without
# any download (`apt-get install --no-download`); only when that fails does the network get its turn (apt-get update, then the normal install).
#
# <source dir> holds conf/dropbear.conf, conf/initramfs.conf.d/neo-preboot.conf and post-kernel/zzz-neo-preboot-pin: the release's install/preboot
# folder, or /usr/local/lib/neo/preboot where stage 80 keeps a copy. The package is installed through apt (an existing outside connection, see
# docs/outside-connections.md); a failed apt run still puts the files in place and returns 2 (stage 80 only warns; `neo-preboot ensure-packages` fails), and the next
# image build refuses to go on without the package, so the previous image is kept. Idempotent. It sets PB_ENSURE_CHANGED=1 when a file changed. It
# never rebuilds an image.

PB_ENSURE_CHANGED=0

pb_ensure_log() { if declare -F log >/dev/null 2>&1; then log "$@"; else printf '==> %s\n' "$*"; fi; }
pb_ensure_warn() { if declare -F warn >/dev/null 2>&1; then warn "$@"; else printf 'warning: %s\n' "$*" >&2; fi; }

# pb_ensure_put <mode> <source> <destination>: installs the file when it differs
pb_ensure_put() {
	if ! cmp -s "$2" "$3" 2>/dev/null; then
		install -d -m 0755 -o root -g root "$(dirname "$3")"
		install -m "$1" -o root -g root "$2" "$3"
		PB_ENSURE_CHANGED=1
	fi
}

pb_ensure_encrypted_host() { # root prefix, source dir, [offline-first]
	local root="$1" src="$2" mode="${3:-}" kdir rc=0 done_offline=0
	PB_ENSURE_CHANGED=0
	[ -f "$src/conf/dropbear.conf" ] && [ -f "$src/conf/initramfs.conf.d/neo-preboot.conf" ] && [ -f "$src/post-kernel/zzz-neo-preboot-pin" ] || {
		pb_ensure_warn "preboot: $src lacks the dropbear options, the image settings or the kernel hook: nothing was installed"
		return 1
	}
	# the lean image
	pb_ensure_put 0644 "$src/conf/initramfs.conf.d/neo-preboot.conf" "$root/etc/initramfs-tools/conf.d/neo-preboot.conf"
	if ! dpkg-query -W -f='${Status}' dropbear-initramfs 2>/dev/null | grep -q 'install ok installed'; then
		pb_ensure_log "preboot: installing dropbear-initramfs (the unlock environment's ssh)"
		if [ "$mode" = offline-first ]; then
			if DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends --no-download dropbear-initramfs; then
				done_offline=1
				pb_ensure_log "preboot: dropbear-initramfs installed from the files downloaded before (no network was used)"
			else
				pb_ensure_warn "preboot: the files downloaded before did not do (a newer candidate, or they are gone): trying the network"
			fi
		fi
		if [ "$done_offline" = 0 ] && ! { DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends dropbear-initramfs; }; then
			pb_ensure_warn "preboot: dropbear-initramfs could not be installed; the next initramfs build refuses to go on without it, so the previous image is kept (apt-get install dropbear-initramfs)"
			rc=2
		fi
	fi
	pb_ensure_put 0644 "$src/conf/dropbear.conf" "$root/etc/dropbear/initramfs/dropbear.conf"
	# the pin after update-grub (zz-update-grub sorts before zzz-): a new kernel's GRUB entry exists only then
	for kdir in postinst.d postrm.d; do
		pb_ensure_put 0755 "$src/post-kernel/zzz-neo-preboot-pin" "$root/etc/kernel/$kdir/zzz-neo-preboot-pin"
	done
	return "$rc"
}
