#!/usr/bin/env bash
# Rehearsal of neo-reinstall-debian.sh against the REAL Debian 13 netboot installer in a QEMU virtual machine (UEFI, OVMF),
# started inside a Docker container. Optional and slow (the guest runs under TCG emulation on an arm64 Mac; the one run so far took 90 minutes on a busy 4-CPU Docker VM):
# it needs the internet (it downloads the real installer and the guest installs from deb.debian.org).
#
#   bash install/tools/test/rehearse-qemu.sh start [OUTDIR]     build the image once, start the container in the background
#   bash install/tools/test/rehearse-qemu.sh start OUTDIR canary   only phase A (the canary, about 7 minutes), then RESULT
#   bash install/tools/test/rehearse-qemu.sh log   [OUTDIR]     show the end of the guest's serial console and the step reached
#   bash install/tools/test/rehearse-qemu.sh stop              stop and remove the container
#
# What it does (inside a privileged container, see --inner): builds three disk images (loop devices, LVM): a target that
# looks like a small computer's SSD (by-id ata-M.2_SSD_512GB_TS1XY94Z20318 scaled to 20 GiB; GPT with a 1 GiB ESP, ext4 /boot and an
# LVM volume group ubuntu-vg with an ext4 root LV, all with content), a USB stick with an EFI system partition and a decoy
# internal disk. Then, with the real tool run in a fake root and the kernel + initrd it built, booted directly in QEMU
# (UEFI, OVMF): phase A a canary run (`prepare --canary`: the installer must stop before writing, the target must be
# unchanged and the firmware must hold the report), phase B the real unattended install (until it reboots, -no-reboot),
# phase C a boot of the installed disk and SSH with the key to check the result. Stick and decoy must be byte-identical
# at the end. OUTDIR gets serial-canary.log, serial-install.log, serial-boot.log, prepare-*.log, postcheck.txt and RESULT.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
NAME=neo-reinstall-test-rehearsal

write_context() {
	cat >"$1/Dockerfile" <<'EOF'
FROM debian:trixie
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils util-linux findutils grep sed gawk cpio gzip xz-utils dpkg gnupg gpgv debian-archive-keyring \
      debconf grub-common qemu-utils sudo openssl whois curl ca-certificates openssh-client procps socat \
      qemu-system-x86 ovmf lvm2 dosfstools e2fsprogs fdisk \
 && rm -rf /var/lib/apt/lists/*
EOF
}

outer() {
	local cmd="${1:-}" out="${2:-$repo/.rehearsal-out}" only="${3:-}" ctx tag
	case "$cmd" in
	start)
		ctx="$(mktemp -d)"
		write_context "$ctx"
		tag="neo-reinstall-rehearse:$(shasum -a 256 "$ctx/Dockerfile" | cut -c1-12)"
		if ! docker image inspect "$tag" >/dev/null 2>&1; then docker build -q -t "$tag" "$ctx" >/dev/null || exit 2; fi
		rm -rf "$ctx"
		mkdir -p "$out"
		docker rm -f "$NAME" >/dev/null 2>&1
		docker run -d --privileged -e NEO_REHEARSE_WATCHDOG_MIN -e "NEO_REHEARSE_ONLY=$only" --name "$NAME" -v "$repo:/repo:ro" -v "$out:/out" "$tag" bash /repo/install/tools/test/rehearse-qemu.sh --inner
		echo "started; follow with: bash install/tools/test/rehearse-qemu.sh log $out"
		;;
	log)
		tail -n 25 "$out/serial-install.log" 2>/dev/null
		echo "--- boot log"
		tail -n 10 "$out/serial-boot.log" 2>/dev/null
		echo "--- result"
		cat "$out/RESULT" 2>/dev/null || echo "(not finished)"
		;;
	shot)
		docker exec "$NAME" bash /repo/install/tools/test/rehearse-qemu.sh --shot
		echo "screenshot: $out/screen.png"
		;;
	stop) docker rm -f "$NAME" ;;
	*)
		echo "usage: rehearse-qemu.sh start|log|shot|stop [OUTDIR [canary]]" >&2
		exit 2
		;;
	esac
}

if [ "${1:-}" = --shot ]; then
	echo 'screendump /out/screen.png -f png' | socat - UNIX-CONNECT:/tmp/mon.sock >/dev/null
	exit 0
fi
if [ "${1:-}" != --inner ]; then
	outer "$@"
	exit $?
fi

# ---------------------------------------------------------------------------------------------------------------------
# inner
# ---------------------------------------------------------------------------------------------------------------------
# bash reads a script while it runs: run from a copy, so that editing the repository does not disturb a rehearsal
if [ -z "${REHEARSE_COPY:-}" ]; then
	cp "$0" /tmp/rehearse-copy.sh
	REHEARSE_COPY=1 exec bash /tmp/rehearse-copy.sh --inner
fi
OD=/out
LOG="$OD/rehearsal.log"
exec >"$LOG" 2>&1
note() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

export NRD_SOURCE_ONLY=1
# shellcheck disable=SC1091
source /repo/install/tools/test/neo-reinstall-debian.test.sh --inner
SIZE=21474836480
gen_key
world
ssh-keygen -q -t ed25519 -N '' -f "$OD/id_rehearse" <<<y >/dev/null
cp "$OD/id_rehearse.pub" "$W/keys"
hash="$(printf 'rehearsal-pass-1' | mkpasswd -m yescrypt -s)"

# ---- the disks: the target looks like the NUC's (GPT: 1 GiB ESP, ext4 /boot, LVM VG ubuntu-vg with an ext4 LV, all with
# content); the stick has an EFI system partition of its own; the decoy is a plain internal disk ----

set -e # building the disks must not go on after a failure
LVMC='activation{udev_rules=0 udev_sync=0 verify_udev_operations=0}'
rm -f "$OD/ssd.img" "$OD/usb.img" "$OD/decoy.img"
qemu-img create -q -f raw "$OD/ssd.img" 20G
qemu-img create -q -f raw "$OD/usb.img" 1G
qemu-img create -q -f raw "$OD/decoy.img" 2G

# the partitions of image $1 as "start size" lines in sectors
parts() { sfdisk -d "$1" | sed -n 's/.*start= *\([0-9]*\), size= *\([0-9]*\),.*/\1 \2/p'; }
# loop device for the partition at sector $2, size $3 of image $1
loopfor() { losetup -f --show -o "$(($2 * 512))" --sizelimit "$(($3 * 512))" "$1"; }

sfdisk -q "$OD/ssd.img" <<EOF
label: gpt
start=2048, size=2097152, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B, name="EFI System Partition"
size=4194304, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4, name="boot"
type=E6D6D379-F507-44C2-A23C-238F2A3DF928, name="lvm"
EOF
sfdisk -q "$OD/usb.img" <<EOF
label: gpt
start=2048, size=204800, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B, name="EFI System Partition"
type=0FC63DAF-8483-4772-8E79-3D69D8477DE4, name="stick data"
EOF
sfdisk -q "$OD/decoy.img" <<EOF
label: gpt
type=0FC63DAF-8483-4772-8E79-3D69D8477DE4, name="decoy data"
EOF

put() { # loop-device fstype label marker-file content
	local mnt
	mnt="$(mktemp -d)"
	case "$2" in
	vfat) mkfs.vfat -F 32 -n "$3" "$1" >/dev/null ;;
	ext4) mkfs.ext4 -q -L "$3" "$1" ;;
	esac
	mount "$1" "$mnt"
	mkdir -p "$(dirname "$mnt/$4")"
	printf '%s\n' "$5" >"$mnt/$4"
	head -c 3000000 /dev/urandom >"$mnt/filler.bin"
	umount "$mnt"
	rmdir "$mnt"
}

mapfile -t sp < <(parts "$OD/ssd.img")
l1="$(loopfor "$OD/ssd.img" ${sp[0]})"
l2="$(loopfor "$OD/ssd.img" ${sp[1]})"
l3="$(loopfor "$OD/ssd.img" ${sp[2]})"
put "$l1" vfat EFI EFI/ubuntu/shimx64.efi "OLD UBUNTU ESP"
put "$l2" ext4 boot grub/grub.cfg "OLD UBUNTU BOOT"
pvcreate -ff -y "$l3" >/dev/null
vgcreate ubuntu-vg "$l3" >/dev/null
lvcreate -q -n ubuntu-lv -l 100%FREE ubuntu-vg --noudevsync --config "$LVMC" >/dev/null
put /dev/mapper/ubuntu--vg-ubuntu--lv ext4 ubuntu-root etc/os-release "OLD UBUNTU ROOT LV"
lvchange -an ubuntu-vg/ubuntu-lv --noudevsync --config "$LVMC"
vgchange -an ubuntu-vg --noudevsync --config "$LVMC" >/dev/null
losetup -d "$l1" "$l2" "$l3"

mapfile -t up < <(parts "$OD/usb.img")
u1="$(loopfor "$OD/usb.img" ${up[0]})"
u2="$(loopfor "$OD/usb.img" ${up[1]})"
put "$u1" vfat STICKEFI EFI/BOOT/BOOTX64.EFI "STICK ESP MUST SURVIVE"
put "$u2" ext4 stick data/readme "STICK DATA MUST SURVIVE"
losetup -d "$u1" "$u2"
mapfile -t dp < <(parts "$OD/decoy.img")
d1="$(loopfor "$OD/decoy.img" ${dp[0]})"
put "$d1" ext4 decoy data/readme "DECOY DATA MUST SURVIVE"
losetup -d "$d1"
sync
set +e
note "disks built: target has ESP + /boot + LVM (ubuntu-vg/ubuntu-lv), stick has an ESP, decoy has data"

# whole-image hashes of the small disks; the first 4 GiB (everything that has content) and the last MiB (backup GPT) of the target
fp() { { head -c 4294967296 "$1"; tail -c 1048576 "$1"; } | sha256sum | cut -d' ' -f1; }
ssd_before="$(fp "$OD/ssd.img")"
usb_before="$(sha256sum "$OD/usb.img" | cut -d' ' -f1)"
decoy_before="$(sha256sum "$OD/decoy.img" | cut -d' ' -f1)"

CODE=/usr/share/OVMF/OVMF_CODE_4M.fd
VARS=/usr/share/OVMF/OVMF_VARS_4M.fd
[ -f "$CODE" ] || CODE=/usr/share/OVMF/OVMF_CODE.fd
[ -f "$VARS" ] || VARS=/usr/share/OVMF/OVMF_VARS.fd
cp "$VARS" "$OD/vars.fd"

disks=(
	-drive "file=$OD/decoy.img,if=none,id=decoy,format=raw" -device "ide-hd,bus=ide.0,drive=decoy,serial=DECOY0001,model=Samsung_Decoy_Disk"
	-device qemu-xhci -drive "file=$OD/usb.img,if=none,id=usb,format=raw" -device "usb-storage,drive=usb,removable=on"
	-drive "file=$OD/ssd.img,if=none,id=ssd,format=raw" -device "ide-hd,bus=ide.1,drive=ssd,serial=TS1XY94Z20318,model=M.2 SSD 512GB"
)
common=(-machine q35 -cpu max -smp 2 -m 3072 -display none -monitor "unix:/tmp/mon.sock,server,nowait"
	-drive "if=pflash,format=raw,readonly=on,file=$CODE" -drive "if=pflash,format=raw,file=$OD/vars.fd"
	-netdev "user,id=n0,hostfwd=tcp::2222-:22" -device "e1000e,netdev=n0")

# runs the tool in the fake root, stages its kernel and initrd (plus a rehearsal-only debug archive) in $OD, sets kargs
stage() { # name tool-args...
	local name="$1"
	shift
	env NEO_ROOT_PREFIX="$R" PATH="$B:$PATH" NRD_R="$R" NRD_FX="$FX" bash "$TOOL" prepare --authorized-keys "$W/keys" --yes \
		--password-hash "$hash" "$@" >"$OD/prepare-$name.log" 2>&1 || {
		note "prepare ($name) failed"
		echo "PREPARE FAILED" >"$OD/RESULT"
		exit 1
	}
	cp "$R/boot/neo-reinstall/linux" "$OD/linux"
	cp "$R/boot/neo-reinstall/initrd.gz" "$OD/initrd.gz"
	# rehearsal only: a later archive replaces /neo/early.sh with a copy that also sends the installer's syslog to the serial port
	rm -rf "$W/dbg"
	mkdir -p "$W/dbg/neo"
	{
		echo 'for fd in 3 4 5 6 7 8 9; do eval "exec $fd>&-"; done'
		echo '( tail -n +1 -F /var/log/syslog ) </dev/null >/dev/ttyS0 2>&1 &'
		cat "$TEMPL/early.sh"
	} >"$W/dbg/neo/early.sh"
	(cd "$W/dbg" && echo neo/early.sh | cpio -o -H newc -R 0:0 --quiet | gzip -9n) >"$W/dbg.cpio.gz"
	cat "$W/dbg.cpio.gz" >>"$OD/initrd.gz"
	sh "$R/etc/grub.d/99_neo_reinstall" >"$OD/menu-$name.cfg"
	kargs="$(sed -n 's/^[[:space:]]*linux [^ ]* //p' "$OD/menu-$name.cfg")"
	note "kernel arguments from the GRUB entry ($name): $kargs"
}

# boots the staged installer; the console parameters go before the trailing --- (they are for the installer only)
install_boot() { # serial-log timeout
	local ka="${kargs% ---}"
	timeout "$2" qemu-system-x86_64 "${common[@]}" "${disks[@]}" -no-reboot -serial "file:$1" \
		-kernel "$OD/linux" -initrd "$OD/initrd.gz" -append "$ka console=ttyS0,115200n8 console=tty0 ---"
}

# ---- phase A: the canary: everything but the write; the target, stick and decoy must stay byte-identical ----
note "phase A: canary run"
stage canary --canary --watchdog-min 60
install_boot "$OD/serial-canary.log" 3600
note "phase A ended (qemu exit $?)"
canary_msg="$(grep -a -c 'CANARY OK' "$OD/serial-canary.log")"
canary_var="$(grep -a -c 'canary-ok disk=' "$OD/vars.fd")"
ssd_after_canary="$(fp "$OD/ssd.img")"
canary_snap="$(grep -a -c 'canary-ok disk=[a-z0-9]* by=[a-z]* snap=ok' "$OD/vars.fd")"
# lines of the installer's syslog (the rehearsal's debug early.sh copies it to the serial port)
wd_started="$(grep -a -c 'neo-reinstall: watchdog: started' "$OD/serial-canary.log")"
wd_timecheck="$(grep -a -c 'neo-reinstall: watchdog: [0-9]* s left of' "$OD/serial-canary.log")"
snap_logged="$(grep -a -c 'neo-reinstall: snapshot: ' "$OD/serial-canary.log")"
note "canary: message on the console $canary_msg time(s), report in the firmware variables $canary_var time(s) (with snap=ok: $canary_snap), target unchanged: $([ "$ssd_before" = "$ssd_after_canary" ] && echo yes || echo NO)"
note "canary: watchdog log line 'started' $wd_started time(s), watchdog time check $wd_timecheck time(s), snapshot line $snap_logged time(s)"
if [ -n "${NEO_REHEARSE_ONLY:-}" ]; then
	{
		echo "canary_message=$canary_msg canary_report_in_firmware=$canary_var canary_report_with_snap_ok=$canary_snap"
		echo "watchdog_started_lines=$wd_started watchdog_time_check_lines=$wd_timecheck snapshot_lines=$snap_logged"
		echo "canary_left_target_unchanged=$([ "$ssd_before" = "$ssd_after_canary" ] && echo yes || echo NO)"
		echo "usb_stick_unchanged=$([ "$usb_before" = "$(sha256sum "$OD/usb.img" | cut -d' ' -f1)" ] && echo yes || echo NO)"
		echo "decoy_disk_unchanged=$([ "$decoy_before" = "$(sha256sum "$OD/decoy.img" | cut -d' ' -f1)" ] && echo yes || echo NO)"
		echo "(canary-only run: the install and the boot phases were skipped)"
	} >"$OD/RESULT"
	note "done (canary only)"
	exit 0
fi

# ---- phase B: the real install onto the partitioned target ----
WDMIN="${NEO_REHEARSE_WATCHDOG_MIN:-20}"
note "phase B: the real install (watchdog $WDMIN min; the tool default is 20)"
stage install --i-know-there-is-no-backup --really --watchdog-min "$WDMIN"
install_boot "$OD/serial-install.log" 10800
rc=$?
note "phase B ended (qemu exit $rc)"

# ---- phase C: boot the installed disk ----
note "phase C: boot the installed disk"
(timeout 1500 qemu-system-x86_64 "${common[@]}" "${disks[@]}" -serial "file:$OD/serial-boot.log" -no-reboot &)
ok=0
SO=(-i "$OD/id_rehearse" -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
for _ in $(seq 1 90); do
	if ssh "${SO[@]}" -o ConnectTimeout=5 -o BatchMode=yes user@127.0.0.1 true 2>/dev/null; then
		ok=1
		break
	fi
	sleep 10
done
S=(ssh "${SO[@]}" -o BatchMode=yes user@127.0.0.1)
if [ "$ok" -eq 1 ]; then
	{
		echo "== marker"; "${S[@]}" cat /var/lib/neo-reinstall-done
		echo "== os"; "${S[@]}" 'grep PRETTY /etc/os-release; uname -r'
		echo "== lsblk"; "${S[@]}" 'lsblk -o NAME,SIZE,MODEL,SERIAL,FSTYPE,MOUNTPOINTS'
		echo "== old contents gone"; "${S[@]}" 'sudo blkid | cut -c1-120; ls /dev/mapper; sudo find /boot/efi -iname "*.efi" | sort'
		echo "== sudo"; "${S[@]}" 'sudo -n true && echo sudo-ok'
		echo "== ssh keys only"; "${S[@]}" 'cat /etc/ssh/sshd_config.d/10-neo-keys-only.conf; sudo sshd -T | grep -iE "^(passwordauthentication|permitrootlogin)"'
		echo "== ssh with a password is refused"; ssh "${SO[@]}" -o PreferredAuthentications=password -o PubkeyAuthentication=no -o BatchMode=yes user@127.0.0.1 true 2>&1 | tail -n 2
		echo "== swap"; "${S[@]}" 'cat /proc/swaps'
		echo "== apt"; "${S[@]}" 'grep -rh non-free-firmware /etc/apt/ | head -3; dpkg -l firmware-realtek | tail -1'
		echo "== network"; "${S[@]}" 'cat /etc/network/interfaces; ip -br a; hostname'
		echo "== efi"; "${S[@]}" 'sudo efibootmgr 2>&1 | head -5'
		echo "== late log"; "${S[@]}" 'cat /var/log/neo-reinstall-late.log'
		echo "== root login"; "${S[@]}" 'sudo passwd -S root'
		echo "== watchdog log (copied from the installer by late.sh)"; "${S[@]}" 'cat /var/log/neo-watchdog.log'
		echo "== disk-check log (copied from the installer by late.sh)"; "${S[@]}" 'cat /var/log/neo-select-disk.log'
	} >"$OD/postcheck.txt" 2>&1
	"${S[@]}" 'sudo poweroff' 2>/dev/null
	sleep 20
fi

usb_after="$(sha256sum "$OD/usb.img" | cut -d' ' -f1)"
decoy_after="$(sha256sum "$OD/decoy.img" | cut -d' ' -f1)"
# why and when the watchdog stopped: its lines in the installer's syslog (copied to the serial port), once each, in order
grep -a -h -e 'neo-reinstall: watchdog' -e 'neo-reinstall: snapshot' -e 'neo-reinstall: target disk is' "$OD/serial-install.log" | awk '!seen[$0]++' >"$OD/watchdog-lines.txt"
{
	echo "canary_message=$canary_msg canary_report_in_firmware=$canary_var"
	echo "canary_left_target_unchanged=$([ "$ssd_before" = "$ssd_after_canary" ] && echo yes || echo NO)"
	echo "install_qemu_exit=$rc"
	echo "installed_system_reachable_by_ssh_key=$ok"
	echo "usb_stick_unchanged=$([ "$usb_before" = "$usb_after" ] && echo yes || echo NO)"
	echo "decoy_disk_unchanged=$([ "$decoy_before" = "$decoy_after" ] && echo yes || echo NO)"
} >"$OD/RESULT"
note "done"
