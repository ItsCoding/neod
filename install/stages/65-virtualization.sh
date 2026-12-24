# shellcheck shell=bash disable=SC2034
# Stage 65: what VMs need from the host: libvirt, QEMU, swtpm, UEFI firmware, the neo user's group access, qcow2 NVRAM
# templates, the two storage pools, the default NAT network and (x86_64) the virtio-win driver ISO.
# Every virsh call is literal `virsh -c qemu:///system ...`: the non-root default would be qemu:///session.
# neo ends up in the libvirt group, which is root-equivalent on this host (spec 4.1).

virt_changed=0
virt_arch="$(uname -m)"

# ---- packages (apt is skipped entirely when all are installed) ----
virt_pkgs=(libvirt-daemon-system libvirt-clients qemu-utils swtpm swtpm-tools ovmf dnsmasq-base)
case "$virt_arch" in
x86_64) virt_pkgs+=(qemu-system-x86) ;;
aarch64) virt_pkgs+=(qemu-system-arm qemu-efi-aarch64) ;;
esac
virt_missing=0
for pkg in "${virt_pkgs[@]}"; do
	[ "$(dpkg-query -W -f='${db:Status-Status}' "$pkg" 2>/dev/null || true)" = installed ] || virt_missing=1
done
if [ "$virt_missing" -eq 1 ]; then
	log "installing libvirt, QEMU, swtpm and UEFI firmware"
	export DEBIAN_FRONTEND=noninteractive
	apt-get update -qq
	apt-get install -y -qq --no-install-recommends "${virt_pkgs[@]}"
	virt_changed=1
fi
if ! systemctl is-active --quiet libvirtd.service || ! systemctl is-enabled --quiet libvirtd.service; then
	systemctl enable --now --quiet libvirtd.service
	virt_changed=1
fi

# ---- the folders neo-helper writes a machine's UEFI and TPM state into (vm.firmware.write) ----
# libvirt makes them only with the first machine that needs them, and neo-helper.service names them as optional
# writable paths (a leading "-"): a helper that started before they existed keeps seeing them read-only. So they are made
# here, before the helper ever runs, with the owner and mode libvirt itself gives them (checked on the dev target:
# nvram is libvirt-qemu 0755, swtpm is root 0711; the swtpm user gets the folders below the root, which libvirt or the
# helper make per machine). An existing folder is left as it is.
virt_fw_made=0
make_firmware_dir() {
	if [ ! -d "$1" ]; then
		install -d -m "$2" -o "$3" -g "$3" "$1"
		virt_fw_made=1
		virt_changed=1
		log "created $1"
	fi
}
make_firmware_dir /var/lib/libvirt/qemu/nvram 0755 libvirt-qemu
make_firmware_dir /var/lib/libvirt/swtpm 0711 root
# neod's own: what a step removes or replaces of those files is kept here. TPM keys, so root alone; under /var/lib/libvirt, which the
# state lock keeps on the encrypted volume.
make_firmware_dir /var/lib/libvirt/neo-firmware 0700 root
if [ "$virt_fw_made" -eq 1 ]; then
	# A running helper was started without them in its sandbox: the next request must start a fresh one.
	systemctl stop neo-helper.service 2>/dev/null || true
fi

# ---- groups: libvirt for virsh, libvirt-qemu for the VNC unix sockets (not kvm: neo never opens /dev/kvm) ----
virt_groups=" $(id -nG "$NEO_USER") "
if [[ "$virt_groups" != *" libvirt "* || "$virt_groups" != *" libvirt-qemu "* ]]; then
	usermod -aG libvirt,libvirt-qemu "$NEO_USER"
	# systemd applies supplementary groups when the service starts.
	NEO_RESTART=1
	virt_changed=1
	log "added $NEO_USER to the groups libvirt and libvirt-qemu"
fi

# ---- NVRAM templates: qcow2 copies of the stock VARS files, so VMs get qcow2 NVRAM (internal snapshots of running VMs) ----
# convert_template SRC DST: redone only when the sha256 of SRC differs from the one recorded in DST.source-sha256.
convert_template() {
	local src="$1" dst="$2" want have=
	[ -f "$src" ] || die "firmware file missing: $src (is the ovmf / qemu-efi-aarch64 package complete?)"
	want="$(sha256sum "$src" | awk '{ print $1 }')"
	[ ! -f "$dst.source-sha256" ] || have="$(cat "$dst.source-sha256")"
	if [ -f "$dst" ] && [ "$have" = "$want" ]; then
		return 0
	fi
	rm -f "$dst.tmp"
	qemu-img convert -f raw -O qcow2 "$src" "$dst.tmp"
	chown root:root "$dst.tmp"
	chmod 0644 "$dst.tmp"
	mv -f "$dst.tmp" "$dst"
	printf '%s\n' "$want" >"$dst.source-sha256.tmp"
	chmod 0644 "$dst.source-sha256.tmp"
	mv -f "$dst.source-sha256.tmp" "$dst.source-sha256"
	virt_changed=1
	log "converted $src to $dst"
}
case "$virt_arch" in
x86_64)
	convert_template /usr/share/OVMF/OVMF_VARS_4M.fd /usr/share/OVMF/OVMF_VARS_4M.qcow2
	convert_template /usr/share/OVMF/OVMF_VARS_4M.ms.fd /usr/share/OVMF/OVMF_VARS_4M.ms.qcow2
	;;
aarch64)
	convert_template /usr/share/AAVMF/AAVMF_VARS.fd /usr/share/AAVMF/AAVMF_VARS.qcow2
	;;
esac

# ---- storage pools ----
# The target path of a defined pool, from its XML.
pool_target() {
	case "$1" in
	"$NEO_POOL_VMS") virsh -c qemu:///system pool-dumpxml --pool "$NEO_POOL_VMS" ;;
	"$NEO_POOL_ISO") virsh -c qemu:///system pool-dumpxml --pool "$NEO_POOL_ISO" ;;
	esac | sed -n 's#.*<path>\(.*\)</path>.*#\1#p' | head -n 1
}
pool_state() {
	case "$1" in
	"$NEO_POOL_VMS") virsh -c qemu:///system pool-info --pool "$NEO_POOL_VMS" ;;
	"$NEO_POOL_ISO") virsh -c qemu:///system pool-info --pool "$NEO_POOL_ISO" ;;
	esac | awk -v key="$2:" '$1 == key { print $2 }'
}
# ensure_pool NAME DIR
ensure_pool() {
	local name="$1" dir="$2" target
	if virsh -c qemu:///system pool-info --pool "$name" >/dev/null 2>&1; then
		target="$(pool_target "$name")"
		[ "$target" = "$dir" ] || die "pool $name exists with target $target, expected $dir; neod never redefines it"
	else
		virsh -c qemu:///system pool-define-as --name "$name" --type dir --target "$dir" >/dev/null
		virsh -c qemu:///system pool-build --pool "$name" >/dev/null
		virt_changed=1
		log "defined the pool $name ($dir)"
	fi
	if [ "$(pool_state "$name" Autostart)" != yes ]; then
		virsh -c qemu:///system pool-autostart --pool "$name" >/dev/null
		virt_changed=1
	fi
	if [ "$(pool_state "$name" State)" != running ]; then
		virsh -c qemu:///system pool-start --pool "$name" >/dev/null
		virt_changed=1
	fi
}
ensure_pool "$NEO_POOL_VMS" "$NEO_POOL_VMS_DIR"
ensure_pool "$NEO_POOL_ISO" "$NEO_POOL_ISO_DIR"

# ---- libvirtd opens no host watchdog (see libvirtd_deny_watchdog in lib.sh) ----
# The rule goes into the local include of Debian's AppArmor profile of libvirtd, and the profile is reloaded on every run while AppArmor
# runs (`apparmor_parser -r` is idempotent; a run whose reload failed is not the last chance), unless the owner switched it off. Not in
# a container (the dev target): its AppArmor is the kernel of the host it runs on. A host where the rule does not hold still installs,
# with a warning that says why (verify.sh says it again).
virt_in_container=0
systemd-detect-virt --container --quiet 2>/dev/null && virt_in_container=1
if [ -f /etc/apparmor.d/usr.sbin.libvirtd ]; then
	install -d -m 0755 -o root -g root /etc/apparmor.d/local
	if libvirtd_deny_watchdog /etc/apparmor.d/local/usr.sbin.libvirtd; then
		virt_changed=1
		log "libvirtd may no longer open a host watchdog (AppArmor)"
	fi
	if [ -r /sys/kernel/security/apparmor/profiles ] && [ ! -e /etc/apparmor.d/disable/usr.sbin.libvirtd ] &&
		[ "$virt_in_container" -eq 0 ] && command -v apparmor_parser >/dev/null 2>&1; then
		apparmor_parser -r /etc/apparmor.d/usr.sbin.libvirtd ||
			warn "could not reload the AppArmor profile of libvirtd; the next run of the installer tries again"
	fi
fi
# A libvirtd that started before its profile was loaded runs without it until it starts again. The installer does not restart it (an
# update never restarts libvirt, see worker-update-no-restart.test.ts): the warning says so, and the next boot applies the profile.
virt_watchdog="$(libvirtd_watchdog_state)"
if [ "$virt_watchdog" != enforced ]; then
	if [ "$virt_in_container" -eq 1 ]; then
		log "in a container libvirtd's AppArmor is the host kernel's: the watchdog rule is not enforced here ($virt_watchdog)"
	else
		warn "libvirtd may open a host watchdog that a disk image's header names (a box reset): $(libvirtd_watchdog_why "$virt_watchdog")"
	fi
fi

# ---- the default NAT network (the NAT option is hidden when it does not exist) ----
if virsh -c qemu:///system net-info --network default >/dev/null 2>&1; then
	net_info="$(virsh -c qemu:///system net-info --network default)"
	if ! grep -Eq '^Autostart:[[:space:]]+yes' <<<"$net_info"; then
		virsh -c qemu:///system net-autostart --network default >/dev/null
		virt_changed=1
	fi
	if ! grep -Eq '^Active:[[:space:]]+yes' <<<"$net_info"; then
		virsh -c qemu:///system net-start --network default >/dev/null
		virt_changed=1
	fi
else
	warn "the libvirt network 'default' is not defined: the NAT option for VMs will be hidden"
fi

# ---- virtio-win driver ISO for Windows guests (x86_64 only) ----
# Pinned URL, SHA-256 from virtio-win.sha256 (trust on first download, see that file), checked before the file is used.
# --virtio-win-iso PATH (VIRTIO_WIN_ISO) uses a copy the owner already has instead of the download: it is copied first and
# the copy is what is hashed and installed, so the bytes that were checked are the bytes that are used.
virtio_win_ensure() {
	local want have='' tmpdir dest="$NEO_POOL_ISO_DIR/$NEO_VIRTIO_WIN"
	want="$(awk -v f="$NEO_VIRTIO_WIN" '$2 == f { print $1 }' "$HERE/virtio-win.sha256")"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "install/virtio-win.sha256 has no hash for $NEO_VIRTIO_WIN"
	if [ -f "$dest" ]; then
		have="$(sha256sum "$dest" | awk '{ print $1 }')"
		[ "$have" != "$want" ] || return 0
	fi
	# A fresh mktemp -d directory under a root-only parent (/var/cache is not world-writable, unlike /var/tmp, so no
	# other user can plant a symlink or win a race). Leftovers of an interrupted download are removed first.
	install -d -m 0700 -o root -g root /var/cache/neo-install
	rm -rf /var/cache/neo-install/virtio-win.*
	tmpdir="$(mktemp -d /var/cache/neo-install/virtio-win.XXXXXX)"
	if [ -n "${VIRTIO_WIN_ISO:-}" ]; then
		log "using $VIRTIO_WIN_ISO as $NEO_VIRTIO_WIN"
		if ! cp -- "$VIRTIO_WIN_ISO" "$tmpdir/$NEO_VIRTIO_WIN"; then
			rm -rf "$tmpdir"
			die "could not read $VIRTIO_WIN_ISO"
		fi
	else
		log "downloading $NEO_VIRTIO_WIN (about 700 MB)"
		if ! curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --max-time 3600 -o "$tmpdir/$NEO_VIRTIO_WIN" "$NEO_VIRTIO_WIN_URL"; then
			rm -rf "$tmpdir"
			die "could not download $NEO_VIRTIO_WIN_URL (re-run, pass --virtio-win-iso PATH with a copy you have, or pass --no-virtio-win)"
		fi
	fi
	have="$(sha256sum "$tmpdir/$NEO_VIRTIO_WIN" | awk '{ print $1 }')"
	if [ "$have" != "$want" ]; then
		rm -rf "$tmpdir"
		die "$NEO_VIRTIO_WIN does not match its pinned SHA-256 (got $have, want $want); nothing was installed"
	fi
	install -m 0644 -o root -g root "$tmpdir/$NEO_VIRTIO_WIN" "$dest"
	rm -rf "$tmpdir"
	virsh -c qemu:///system pool-refresh --pool "$NEO_POOL_ISO" >/dev/null
	virt_changed=1
}
if [ "$virt_arch" = x86_64 ]; then
	if [ "$NO_VIRTIO_WIN" -eq 1 ]; then
		log "virtio-win skipped (--no-virtio-win)"
	else
		virtio_win_ensure
	fi
fi

env_set "$NEO_ENV_FILE" NEO_VM_ACCEL "$NEO_ACCEL"
chown root:"$NEO_USER" "$NEO_ENV_FILE"
chmod 0640 "$NEO_ENV_FILE"

if [ "$virt_changed" -eq 0 ]; then
	log "virtualization: no change"
fi
