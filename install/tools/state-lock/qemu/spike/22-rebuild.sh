#!/bin/bash
# Spike: opens the target (on the NVMe disk of the guest "a"), applies knobs and rebuilds its initramfs. Knobs as VAR=VALUE arguments:
#   IPLINE=...  (initramfs.conf IP=, empty string removes it)  TS_STATE=path-in-target-or-empty  WITH_CRYPTSETUP=0|1  WITH_NODE=0|1  TS_FLAGS=...  MODULES=most|dep
#   AUTHKEYS=restricted|none|both   DNSMASQ=0|1
set -euo pipefail
PW='spike-pw-0123456789'
M=/mnt/t
for a in "$@"; do export "${a?}"; done
nv="/dev/$(lsblk -dn -o NAME,SERIAL | awk '$2 == "NEOMOVE000002" { print $1 }')"
umount -R "$M" 2>/dev/null || true
cryptsetup close neo-root 2>/dev/null || true
printf '%s' "$PW" | cryptsetup open --key-file=- "${nv}p3" neo-root
mount /dev/mapper/neo-root "$M"
mount "${nv}p2" "$M/boot"
mount "${nv}p1" "$M/boot/efi"
for d in dev dev/pts proc sys run; do mount --bind "/$d" "$M/$d"; done
E="$M/etc/neo/preboot/spike.env"
for f in hook-neo-preboot:hooks init-premount-neo-preboot:scripts/init-premount local-top-neo-preboot:scripts/local-top init-bottom-neo-preboot:scripts/init-bottom; do install -m 0755 "/home/user/proto/${f%%:*}" "$M/etc/initramfs-tools/${f##*:}/neo-preboot"; done
install -m 0644 /home/user/proto/unlock-spike.js "$M/opt/neo/current/app/dist/preboot/unlock-spike.js"
setv() { # file key value
	if grep -q "^$2=" "$1"; then sed -i "s#^$2=.*#$2=$3#" "$1"; else echo "$2=$3" >>"$1"; fi
}
[ -z "${TS_STATE+x}" ] || setv "$E" TS_STATE "$TS_STATE"
[ -z "${WITH_CRYPTSETUP+x}" ] || setv "$E" WITH_CRYPTSETUP "$WITH_CRYPTSETUP"
[ -z "${WITH_TSCLI+x}" ] || setv "$E" WITH_TSCLI "$WITH_TSCLI"
[ -z "${WITH_NODE+x}" ] || setv "$E" WITH_NODE "$WITH_NODE"
[ -z "${DNSMASQ+x}" ] || setv "$E" WITH_DNSMASQ "$DNSMASQ"
if [ -n "${TS_FLAGS+x}" ]; then sed -i '/^TS_FLAGS=/d' "$M/etc/neo/preboot/conf.env"; echo "TS_FLAGS=\"$TS_FLAGS\"" >>"$M/etc/neo/preboot/conf.env"; fi
ic="$M/etc/initramfs-tools/initramfs.conf"
if [ -n "${IPLINE+x}" ]; then
	sed -i '/^IP=/d' "$ic"
	[ -z "$IPLINE" ] || echo "IP=$IPLINE" >>"$ic"
fi
if [ -n "${MODULES+x}" ]; then sed -i '/^MODULES=/d' "$ic"; echo "MODULES=$MODULES" >>"$ic"; fi
if [ -n "${AUTHKEYS+x}" ]; then
	a="$M/etc/dropbear/initramfs/authorized_keys"
	case "$AUTHKEYS" in
	restricted) grep 'command=' "$a" >"$a.new" ;;
	none) : >"$a.new" ;;
	both) cp "$a" "$a.new" ;;
	esac
	mv "$a.new" "$a"
fi
grep -E '^(IP|MODULES)=' "$ic" || true
cat "$E"
ver=6.12.122+deb13-amd64
t0=$(date +%s)
chroot "$M" update-initramfs -u -k "$ver" 2>&1 | tail -20
info S1 "rebuild took $(($(date +%s) - t0)) s; image $(stat -c %s "$M/boot/initrd.img-$ver") bytes"
cp "$M/boot/initrd.img-$ver" "$M/boot/initrd.img-6.12.99-spike-amd64"
sync
for d in run sys proc dev/pts dev; do umount "$M/$d" 2>/dev/null || true; done
umount -R "$M"
cryptsetup close neo-root
