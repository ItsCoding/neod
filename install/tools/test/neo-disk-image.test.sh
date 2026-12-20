#!/usr/bin/env bash
# Tests of install/tools/neo-disk-image.sh.
#
#   bash install/tools/test/neo-disk-image.test.sh [test-name ...]
#
# The tool needs the kernel's device-mapper snapshot target, the nbd module and root. Docker Desktop's kernel has no
# dm-snapshot, and the tests must never touch the LVM of the machine they run on, so they run in a small QEMU virtual machine
# (a Debian kernel and root file system, 3 GB RAM) started inside a Docker container: the first run builds the image
# neo-diskimg-test:<hash> (about 1.5 GB, a few minutes), later runs reuse it. Under TCG emulation (no /dev/kvm) one full run
# takes about 10 minutes; name tests to run only those. Inside the VM the tests build a fake source disk from a sparse file
# (GPT, ESP, /boot, LVM with VG ubuntu-vg and a full-size LV ubuntu-lv), run the tool against it, and check the qcow2 it
# makes by attaching it with qemu-nbd and activating its VG with LVM.
#
# Tests: dryrun refuse_vg_full refuse_signature refuse_out_on_source refuse_non_lvm refuse_cold_mounted refuse_boot_busy
#        refuse_loop_snappv corrupt live cold plain term busy kill overflow monitor nospace blockcopy tar compress
# Not testable in this VM (it has no udev, GNU coreutils, a Debian initramfs and no LVM devices file): udev settling
# (`udevadm settle`, here only the rescan retries are exercised), the Rust uutils coreutils of Ubuntu 26.04 (the tool tries the
# dd/df/stat/sync features it needs once at the start and says so when they fail), `lvmdevices --deldev`, a comma-decimal
# locale (the VM has only C; the tool sets LC_ALL=C itself), and a deterministic fsck failure. The refusal of a loop device as
# --snap-pv is tested (refuse_loop_snappv); the other tests switch it off with NEO_DISK_IMAGE_ALLOW_LOOP=1.
# Inner mode (--inner) runs the tests directly. It does real LVM work on the machine it runs on: only inside the VM.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ALL_TESTS="dryrun refuse_vg_full refuse_signature refuse_out_on_source refuse_non_lvm refuse_cold_mounted refuse_boot_busy refuse_loop_snappv corrupt live cold plain term busy kill overflow monitor nospace blockcopy tar compress"

# =====================================================================================================================
# Outer: build the VM image and run the inner tests in it
# =====================================================================================================================

write_vm_context() { # dir
	local d="$1"
	cat >"$d/Dockerfile" <<'EOF'
ARG DEBARCH=arm64
FROM debian:trixie AS guest
ARG DEBARCH
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      linux-image-${DEBARCH} initramfs-tools kmod lvm2 dmsetup qemu-utils fdisk util-linux e2fsprogs dosfstools \
      pv procps bash coreutils findutils grep sed gawk shellcheck ca-certificates rsync tar attr acl \
 && rm -rf /var/lib/apt/lists/*
COPY neo-vm-init /neo-vm-init
RUN chmod 0755 /neo-vm-init && mkdir -p /vm /rootfs \
 && tar -C / --exclude=./rootfs --exclude=./vm --exclude=./proc --exclude=./sys --exclude=./dev --exclude=./run --exclude=./tmp -cf - . | tar -C /rootfs -xf - \
 && mkdir -p /rootfs/proc /rootfs/sys /rootfs/dev /rootfs/run /rootfs/tmp /rootfs/work \
 && cp /boot/vmlinuz-* /vm/vmlinuz && cp /boot/initrd.img-* /vm/initrd.img \
 && sz="$(du -sm /rootfs | cut -f1)" && truncate -s "$((sz + sz / 4 + 300))M" /vm/root.img \
 && mke2fs -q -t ext4 -F -E root_owner=0:0 -d /rootfs /vm/root.img

FROM debian:trixie
ARG DEBARCH
ENV DEBIAN_FRONTEND=noninteractive
RUN case "$DEBARCH" in arm64) p=qemu-system-arm ;; *) p=qemu-system-x86 ;; esac \
 && apt-get update && apt-get install -y --no-install-recommends "$p" \
 && rm -rf /var/lib/apt/lists/*
COPY --from=guest /vm /vm
COPY run-vm.sh /vm/run-vm.sh
EOF
	cat >"$d/neo-vm-init" <<'EOF'
#!/bin/bash
# PID 1 of the test VM: mounts, loads the modules the tool needs, runs the tests from the 9p share /work, powers off.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev 2>/dev/null
mkdir -p /dev/pts /dev/shm
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /run
mount -t tmpfs tmpfs /tmp
mkdir -p /var/tmp /run/lock
mount -t tmpfs -o size=2g tmpfs /var/tmp
modprobe 9pnet_virtio
modprobe 9p
mount -t 9p -o trans=virtio,version=9p2000.L work /work
modprobe loop
modprobe dm_mod
modprobe dm_snapshot
modprobe nbd max_part=16 nbds_max=8
# no udev in this VM: LVM must not wait for it
mkdir -p /etc/lvm
printf '%s\n' 'activation { udev_sync = 0 udev_rules = 0 }' 'devices { obtain_device_list_from_udev = 0 }' >/etc/lvm/lvm.conf
export NEO_DISK_IMAGE_TEST_VM=1
args="$(cat /work/args 2>/dev/null)"
echo "VM up: $(uname -r), dm targets: $(dmsetup targets | tr '\n' ' ')"
# shellcheck disable=SC2086
bash /work/install/tools/test/neo-disk-image.test.sh --inner $args 2>&1 | tee /work/log
echo "${PIPESTATUS[0]}" >/work/result
sync
echo 1 >/proc/sys/kernel/sysrq
echo o >/proc/sysrq-trigger
sleep 30
EOF
	cat >"$d/run-vm.sh" <<'EOF'
#!/bin/sh
# Boots the guest (the Debian kernel and root image of this container) with /work shared over 9p.
set -e
case "$(uname -m)" in
aarch64) bin=qemu-system-aarch64; mach="-machine virt"; cpu="-cpu max"; con=ttyAMA0 ;;
*) bin=qemu-system-x86_64; mach="-machine q35"; cpu="-cpu max"; con=ttyS0 ;;
esac
accel="-accel tcg,thread=multi"
if [ -w /dev/kvm ]; then accel="-accel kvm"; cpu="-cpu host"; fi
# shellcheck disable=SC2086
exec $bin $mach $cpu $accel -smp 4 -m 3072 -nographic -no-reboot -nic none \
	-kernel /vm/vmlinuz -initrd /vm/initrd.img \
	-append "console=$con root=/dev/vda rw init=/neo-vm-init quiet loglevel=4 panic=-1" \
	-drive if=none,id=root,file=/vm/root.img,format=raw,snapshot=on -device virtio-blk-pci,drive=root \
	-virtfs local,path=/work,mount_tag=work,security_model=none,id=work
EOF
	chmod +x "$d/neo-vm-init" "$d/run-vm.sh"
}

sha_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -c1-12; else shasum -a 256 | cut -c1-12; fi; }

outer() {
	command -v docker >/dev/null 2>&1 || { echo "docker is needed (the tests run in a QEMU VM inside a container)" >&2; exit 2; }
	local ctx work arch tag rc=0
	ctx="$(mktemp -d)"
	work="$(mktemp -d)"
	trap 'rm -rf "$ctx" "$work"' EXIT
	write_vm_context "$ctx"
	arch="$(docker version --format '{{.Server.Arch}}')"
	tag="neo-diskimg-test:$(cat "$ctx/Dockerfile" "$ctx/neo-vm-init" "$ctx/run-vm.sh" | sha_of)-$arch"
	if ! docker image inspect "$tag" >/dev/null 2>&1; then
		echo "==> building $tag (first run only; a few minutes)"
		docker build --build-arg "DEBARCH=$arch" -t "$tag" "$ctx" || exit 2
	fi
	mkdir -p "$work/install/tools/test"
	cp "$here/../neo-disk-image.sh" "$work/install/tools/"
	cp "$here/neo-disk-image.test.sh" "$work/install/tools/test/"
	printf '%s' "$*" >"$work/args"
	echo "==> booting the VM (TCG emulation is slow: the first lines take about a minute)"
	docker run --rm --name "neo-diskimg-test-$$" -v "$work:/work" "$tag" /vm/run-vm.sh || rc=$?
	if [ ! -s "$work/result" ]; then
		echo "the VM did not finish (docker exit $rc)" >&2
		exit 2
	fi
	exit "$(cat "$work/result")"
}

# =====================================================================================================================
# Inner: the tests
# =====================================================================================================================

TOOL="$here/../neo-disk-image.sh"
T=/var/tmp/neo-di
VG=ubuntu-vg
LVN=ubuntu-lv
LVDEV=/dev/mapper/ubuntu--vg-ubuntu--lv
SRC='' SNAPPV='' PLAINDISK='' BULK_MD5='' SPARSE_MD5='' SRC_FS_UUID='' SRC_FS_PROPS_BEFORE=''
OUTD=$T/out
PASS=0 FAIL=0

ok() { echo "  PASS: $1"; PASS=$((PASS + 1)); }
bad() { echo "  FAIL: $1"; FAIL=$((FAIL + 1)); }
check() { # name command...
	local name="$1"
	shift
	if "$@"; then
		ok "$name"
	else
		bad "$name"
		return 1
	fi
}
contains() { grep -q -- "$2" "$1"; }
not_contains() { ! grep -q -- "$2" "$1"; }

wait_for() { # seconds command...
	local n="$1"
	shift
	for _ in $(seq 1 $((n * 5))); do
		"$@" && return 0
		sleep 0.2
	done
	return 1
}

# Without udev nobody asks the kernel to scan a freshly written partition table: ask again every few seconds, as the tool does.
wait_nodes() { # disk count
	local n i
	for i in $(seq 1 150); do
		n=0
		for p in $(seq 1 "$2"); do [ -b "${1}p$p" ] && n=$((n + 1)); done
		[ "$n" -eq "$2" ] && return 0
		if [ $((i % 15)) -eq 0 ]; then
			blockdev --rereadpt "$1" >/dev/null 2>&1
			partx -a "$1" >/dev/null 2>&1
		fi
		sleep 0.2
	done
	return 1
}

fixture_up() {
	mkdir -p "$T" "$OUTD" /mnt/src /mnt/v-root /mnt/v-boot /mnt/v-esp
	truncate -s 384M "$T/src.img"
	SRC="$(losetup --find --show -P "$T/src.img")"
	sfdisk -q "$SRC" <<EOF
label: gpt
unit: sectors

start=2048, size=16384, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B
start=18432, size=81920, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4
start=100352, type=E6D6D379-F507-44C2-A23C-238F2A3DF928
EOF
	wait_nodes "$SRC" 3 || { echo "partition nodes of $SRC missing"; exit 2; }
	mkfs.vfat -n ESP "${SRC}p1" >/dev/null
	mkfs.ext4 -q -F -L boot "${SRC}p2"
	pvcreate -q -y "${SRC}p3" >/dev/null
	vgcreate -q "$VG" "${SRC}p3" >/dev/null
	lvcreate -q -y -l 100%FREE -n "$LVN" "$VG" >/dev/null
	# not the mkfs defaults (label, no dir_nlink): the file copy has to reproduce them
	mkfs.ext4 -q -F -L ubuntu-rootfs -O ^dir_nlink "$LVDEV"
	SRC_FS_UUID="$(blkid -s UUID -o value "$LVDEV")" # grub finds the root by this UUID: the copy must keep it
	SRC_FS_PROPS_BEFORE="$(fs_props "$LVDEV")"
	src_up
	echo "esp-marker" >/mnt/src/boot/efi/esp.txt
	echo "boot-marker" >/mnt/src/boot/boot.txt
	echo "root-marker" >/mnt/src/root.txt
	dd if=/dev/urandom of=/mnt/src/big.bin bs=1M count=60 status=none
	dd if=/dev/urandom of=/mnt/src/bulk.bin bs=1M count=40 status=none
	# what a file-level copy must carry over
	mkdir -p /mnt/src/data /mnt/src/etc /mnt/src/tmp /mnt/src/proc /mnt/src/sys /mnt/src/dev /mnt/src/run
	chmod 1777 /mnt/src/tmp
	chmod 555 /mnt/src/proc
	echo stale >/mnt/src/tmp/stale.txt
	echo stale >/mnt/src/run/stale.pid
	echo hl >/mnt/src/data/hl1
	ln /mnt/src/data/hl1 /mnt/src/data/hl2
	ln -s root.txt /mnt/src/data/link
	ln -s /nonexistent /mnt/src/data/dangling
	echo owned >/mnt/src/data/owned.txt
	chown 1234:5678 /mnt/src/data/owned.txt
	chmod 640 /mnt/src/data/owned.txt
	setfattr -n user.neo -v xattr-value /mnt/src/data/owned.txt
	setfacl -m u:4321:r /mnt/src/data/owned.txt
	truncate -s 100M /mnt/src/data/sparse.img
	dd if=/dev/urandom of=/mnt/src/data/sparse.img bs=1M count=1 seek=50 conv=notrunc status=none
	# a fully allocated swap file full of stale "memory" (a host with a swap file): not copied, recreated empty
	dd if=/dev/urandom of=/mnt/src/swap.img bs=1M count=16 status=none
	chmod 600 /mnt/src/swap.img
	mkswap -q -U 5a5a5a5a-1111-4222-8333-444455556666 /mnt/src/swap.img >/dev/null
	# an LVM devices file lists the source's PV id; netplan matches the NIC by MAC address
	mkdir -p /mnt/src/etc/lvm/devices /mnt/src/etc/netplan /mnt/src/etc/cloud
	echo 'IDTYPE=lvmpvid IDNAME=oldpvid DEVNAME=/dev/sda3 PVID=oldpvid' >/mnt/src/etc/lvm/devices/system.devices
	printf '%s\n' 'network:' '  version: 2' '  ethernets:' '    enp2s0:' '      match: {macaddress: "68:1d:ef:00:00:17"}' '      set-name: enp2s0' '      dhcp4: true' >/mnt/src/etc/netplan/00-installer-config.yaml
	# Ubuntu names the root device in fstab by the LVM UUIDs
	printf '%s\n' "/dev/disk/by-id/dm-uuid-LVM-$(vgs --noheadings -o vg_uuid "$VG" | tr -d ' -')$(lvs --noheadings -o lv_uuid "$VG/$LVN" | tr -d ' -') / ext4 defaults 0 1" \
		"UUID=$(blkid -s UUID -o value "${SRC}p2") /boot ext4 defaults 0 1" "/swap.img none swap sw 0 0" >/mnt/src/etc/fstab
	BULK_MD5="$(md5sum /mnt/src/bulk.bin | cut -d' ' -f1)"
	SPARSE_MD5="$(dd if=/mnt/src/data/sparse.img bs=1M skip=50 count=1 2>/dev/null | md5sum | cut -d' ' -f1)"
	sync
	truncate -s 128M "$T/snap.img"
	SNAPPV="$(losetup --find --show "$T/snap.img")"
	# a second, plain disk (no LVM)
	truncate -s 96M "$T/plain.img"
	PLAINDISK="$(losetup --find --show -P "$T/plain.img")"
	sfdisk -q "$PLAINDISK" <<EOF
label: gpt
unit: sectors

start=2048, size=16384, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B
start=18432, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4
EOF
	wait_nodes "$PLAINDISK" 2 || { echo "partition nodes of $PLAINDISK missing"; exit 2; }
	mkfs.vfat -n PLAINESP "${PLAINDISK}p1" >/dev/null
	mkfs.ext4 -q -F -L plainroot "${PLAINDISK}p2"
	mkdir -p /mnt/p && mount "${PLAINDISK}p2" /mnt/p && echo "plain-marker" >/mnt/p/plain.txt && umount /mnt/p
}

src_up() {
	mountpoint -q /mnt/src && return 0
	lvchange -q -ay "$VG/$LVN" || return 1
	mount "$LVDEV" /mnt/src || return 1
	mkdir -p /mnt/src/boot
	mount "${SRC}p2" /mnt/src/boot || return 1
	mkdir -p /mnt/src/boot/efi
	mount "${SRC}p1" /mnt/src/boot/efi || return 1
}

src_down() {
	mountpoint -q /mnt/src/boot/efi && umount /mnt/src/boot/efi
	mountpoint -q /mnt/src/boot && umount /mnt/src/boot
	mountpoint -q /mnt/src && umount /mnt/src
	return 0
}

fixture_down() {
	local d
	src_down
	umount /mnt/p 2>/dev/null
	for d in /sys/block/nbd*/pid; do
		[ -e "$d" ] && qemu-nbd -d "/dev/$(basename "$(dirname "$d")")" >/dev/null 2>&1
	done
	lvchange -q -an "$VG" 2>/dev/null
	vgremove -q -f "$VG" 2>/dev/null
	[ -z "$SNAPPV" ] || losetup -d "$SNAPPV" 2>/dev/null
	[ -z "$PLAINDISK" ] || losetup -d "$PLAINDISK" 2>/dev/null
	[ -z "$SRC" ] || losetup -d "$SRC" 2>/dev/null
	rm -rf "$T"
}

# Runs the tool; output in $T/last.log, status returned.
tool() {
	# the tests have no second physical disk: a loop device stands in for the snapshot stick (the tool refuses it otherwise)
	NEO_DISK_IMAGE_ALLOW_LOOP=1 bash "$TOOL" --yes "$@" >"$T/last.log" 2>&1
}

nbd_attached() {
	local d
	for d in /sys/block/nbd*/pid; do [ -e "$d" ] && return 0; done
	return 1
}

# The source must be exactly as it was before a run: one PV, no snapshot, nothing attached, no partial files, still mounted.
state_clean() {
	local n why=''
	n="$(vgs --noheadings -o pv_count "$VG" 2>/dev/null | tr -d ' ')"
	[ "$n" = 1 ] || why="$why pv_count=$n"
	lvs --noheadings -o lv_name "$VG" 2>/dev/null | grep -q neo-img-snap && why="$why snapshot-left"
	pvs --noheadings -o pv_name 2>/dev/null | grep -qw "$SNAPPV" && why="$why snappv-still-pv"
	[ "$(lvs --noheadings -o lv_name "$VG" 2>/dev/null | tr -d ' ' | tr '\n' ,)" = "$LVN," ] || why="$why lv-list"
	nbd_attached && why="$why nbd-attached"
	compgen -G "$OUTD/*.partial" >/dev/null && why="$why partial-file"
	compgen -G "$OUTD/*.build" >/dev/null && why="$why build-file"
	[ -z "$(losetup -nO NAME,BACK-FILE | grep nbd)" ] || why="$why loop-on-nbd"
	mountpoint -q /mnt/src || why="$why source-unmounted"
	# /boot and the ESP are remounted read-only for their copy and must be read-write again
	findmnt -rno OPTIONS /mnt/src/boot | tr ',' '\n' | grep -qx rw || why="$why boot-not-rw"
	findmnt -rno OPTIONS /mnt/src/boot/efi | tr ',' '\n' | grep -qx rw || why="$why esp-not-rw"
	pgrep -f '/run/neo-disk-image\.[A-Za-z0-9]+/(src|dst)' >/dev/null && why="$why copy-process-left"
	findmnt -rn | grep -q '^/run/neo-disk-image\.' && why="$why work-mount-left"
	compgen -G '/run/neo-disk-image.??????' >/dev/null && why="$why work-dir-left"
	compgen -G '/var/tmp/neo-disk-image.??????' >/dev/null && why="$why bigdir-left"
	[ -z "$(dmsetup ls | grep -v -e ubuntu--vg-ubuntu--lv -e 'No devices')" ] || why="$why stray-dm-device($(dmsetup ls | tr '\n' ' '))"
	if [ -n "$why" ]; then
		echo "    state not clean:$why"
		return 1
	fi
}

# Attaches an image read-write (a copy is passed in) and waits for its partitions.
img_attach() { # image count -> sets NB
	NB=/dev/nbd6
	qemu-nbd --connect="$NB" --format=qcow2 "$1" || { echo "    qemu-nbd --connect failed"; return 1; }
	blockdev --rereadpt "$NB" # without udev nobody opens the device, so the kernel scans no partitions
	wait_nodes "$NB" "$2" || { echo "    partition nodes missing: $(ls "$NB"* | tr '\n' ' ')"; sfdisk -d "$NB" | head -n 12; return 1; }
}
quiet() { "$@" >/dev/null 2>&1; }
img_detach() {
	sync
	qemu-nbd -d "$NB" >/dev/null
	wait_for 10 test ! -e "/sys/block/$(basename "$NB")/pid"
}

uuids() { sfdisk --dump "$1" | grep -o 'uuid=[^,]*' | sort | tr '\n' ' '; }

# Checks an image made from the fake LVM disk. Args: image, md5 of big.bin expected, "after" (present|absent).
# The source LV is taken down for the check and brought back at the end: a VG with the same name cannot be activated twice.
verify_lvm_image() {
	local img="$1" want_md5="$2" after="$3" copy="$T/verify.qcow2" cfg="$T/vlvm" fail=0 got want_size want_fs
	check "sha256 file matches" bash -c "cd $(dirname "$img") && sha256sum -c $(basename "$img").sha256 >/dev/null"
	check "qemu-img check" quiet qemu-img check "$img"
	check "manifest exists" test -s "$img.manifest.txt"
	check "image, .sha256 and manifest are readable by root only (0600)" test "$(stat -c %a "$img" "$img.sha256" "$img.manifest.txt" | sort -u | tr '\n' ' ')" = "600 "
	check "manifest states what was verified" contains "$img.manifest.txt" 'every file of the written root file system compared by checksum with the snapshot'
	check "manifest: partitions by sha256, fs check" bash -c "grep -q 'sha256 of the image.s partition equals sha256 of the source partition' $img.manifest.txt && grep -q 'e2fsck -fn clean' $img.manifest.txt"
	cp "$img" "$copy"
	# the source LV goes down first and no host LVM command runs while the image is attached: its VG has the same name
	want_size="$(lvs --noheadings --nosuffix --units b -o lv_size "$VG/$LVN" | tr -d ' ')"
	want_fs="$(fs_props "$LVDEV")"
	check "the run did not change the source's UUID, label, geometry or features" test "$want_fs" = "$SRC_FS_PROPS_BEFORE" ||
		printf '    before: %s\n    after:  %s\n' "$SRC_FS_PROPS_BEFORE" "$want_fs"
	src_down
	lvchange -q -an "$VG/$LVN"
	img_attach "$copy" 3 || { bad "attach the image"; return 1; }
	check "same partition GUIDs as the source" test "$(uuids "$NB")" = "$(uuids "$SRC")"
	mount "${NB}p2" /mnt/v-boot && mount "${NB}p1" /mnt/v-esp || fail=1
	check "boot copy has its marker" test "$(cat /mnt/v-boot/boot.txt 2>/dev/null)" = boot-marker
	check "ESP copy has its marker" test "$(cat /mnt/v-esp/esp.txt 2>/dev/null)" = esp-marker
	umount /mnt/v-boot /mnt/v-esp 2>/dev/null
	# LVM on the image, seen alone (private config), with the source LV down so the device-mapper names are free
	mkdir -p "$cfg/lock"
	cat >"$cfg/lvm.conf" <<EOF
devices {
	filter = [ "a|^${NB}p3\$|", "r|.*|" ]
	obtain_device_list_from_udev = 0
	use_devicesfile = 0
}
activation { udev_sync = 0
	udev_rules = 0 }
global { locking_dir = "$cfg/lock" }
EOF
	check "image holds VG $VG with LV $LVN of the source's size" test "$(LVM_SYSTEM_DIR=$cfg lvm lvs --noheadings --nosuffix --units b -o vg_name,lv_name,lv_size 2>/dev/null | tr -s ' ')" = " $VG $LVN $want_size"
	check "image VG is activated by LVM" env LVM_SYSTEM_DIR="$cfg" lvm lvchange -q -ay "$VG/$LVN"
	check "e2fsck -fn is clean on the image's root file system" quiet e2fsck -fn "$LVDEV"
	if mount "$LVDEV" /mnt/v-root; then
		check "root marker" test "$(cat /mnt/v-root/root.txt 2>/dev/null)" = root-marker
		check "file written before the snapshot is present" test "$(cat /mnt/v-root/before.txt 2>/dev/null)" = before
		got="$(md5sum /mnt/v-root/big.bin | cut -d' ' -f1)"
		check "big.bin is the content at snapshot time" test "$got" = "$want_md5"
		if [ "$after" = absent ]; then
			check "file written after the snapshot is absent" test ! -e /mnt/v-root/after.txt
		else
			check "file written before the run is present" test -e /mnt/v-root/after.txt
		fi
		check "bulk.bin intact" test "$(md5sum /mnt/v-root/bulk.bin | cut -d' ' -f1)" = "$BULK_MD5"
		check "same file system UUID, label, block size, inode count and features" test "$(fs_props "$LVDEV")" = "$want_fs" ||
			printf '    source: %s\n    image:  %s\n' "$want_fs" "$(fs_props "$LVDEV")"
		check "owner and mode survive" test "$(stat -c '%u:%g %a' /mnt/v-root/data/owned.txt)" = "1234:5678 640"
		check "xattr survives" test "$(getfattr -n user.neo --only-values /mnt/v-root/data/owned.txt 2>/dev/null)" = xattr-value
		check "ACL survives" bash -c "getfacl -c /mnt/v-root/data/owned.txt 2>/dev/null | grep -q '^user:4321:r--'"
		check "hard links survive" test "$(stat -c '%i %h' /mnt/v-root/data/hl1)" = "$(stat -c '%i %h' /mnt/v-root/data/hl2)" -a "$(stat -c %h /mnt/v-root/data/hl1)" = 2
		check "symlinks survive" test "$(readlink /mnt/v-root/data/link)" = root.txt -a "$(readlink /mnt/v-root/data/dangling)" = /nonexistent
		check "sparse file keeps its size" test "$(stat -c %s /mnt/v-root/data/sparse.img)" = 104857600
		check "sparse file stays sparse" test "$(du -k /mnt/v-root/data/sparse.img | cut -f1)" -lt 10000
		check "sparse file content" test "$(dd if=/mnt/v-root/data/sparse.img bs=1M skip=50 count=1 2>/dev/null | md5sum | cut -d' ' -f1)" = "$SPARSE_MD5"
		if [ "${EXPECT_COPY:-file}" = file ]; then
			check "contents of /tmp and /run are left out" test ! -e /mnt/v-root/tmp/stale.txt -a ! -e /mnt/v-root/run/stale.pid
		fi
		check "tmp keeps 1777, mount-point directories exist" test "$(stat -c %a /mnt/v-root/tmp)" = 1777 -a "$(stat -c %a /mnt/v-root/proc)" = 555 -a -d /mnt/v-root/sys -a -d /mnt/v-root/dev -a -d /mnt/v-root/run
		check "fstab: root device now by mapper name" grep -q "^$LVDEV / ext4" /mnt/v-root/etc/fstab
		check "fstab: no dm-uuid left, other lines intact" bash -c "! grep -q dm-uuid /mnt/v-root/etc/fstab && grep -q '^UUID=.* /boot ext4' /mnt/v-root/etc/fstab && grep -q '^/swap.img' /mnt/v-root/etc/fstab"
		check "fs UUID is the source's (grub finds the root by it)" test "$(blkid -s UUID -o value "$LVDEV")" = "$SRC_FS_UUID"
		check "LVM devices file of the source is out of the way" bash -c "test ! -e /mnt/v-root/etc/lvm/devices/system.devices && test -e /mnt/v-root/etc/lvm/devices/system.devices.nuc-*"
		check "manifest says what happened to the devices file" contains "$img.manifest.txt" 'system.devices'
		if [ "${EXPECT_COPY:-file}" = file ]; then
			check "swap file: same size, mode 600" test "$(stat -c '%s %a' /mnt/v-root/swap.img)" = "16777216 600"
			check "swap file: valid swap area with the same UUID" test "$(blkid -p -s UUID -o value /mnt/v-root/swap.img)" = 5a5a5a5a-1111-4222-8333-444455556666
			check "swap file: content was not copied" test "$(dd if=/mnt/v-root/swap.img bs=1M skip=1 2>/dev/null | md5sum | cut -d' ' -f1)" = "$(head -c 15728640 /dev/zero | md5sum | cut -d' ' -f1)"
			check "manifest lists the recreated swap file" contains "$img.manifest.txt" 'swap.img.*recreated empty'
		fi
		if [ "${FIXNET:-0}" = 1 ]; then
			check "--fix-netplan: old files kept aside, DHCP config in place" bash -c "test -e /mnt/v-root/etc/netplan/nuc-old/00-installer-config.yaml && test ! -e /mnt/v-root/etc/netplan/00-installer-config.yaml && grep -q 'dhcp-identifier: mac' /mnt/v-root/etc/netplan/01-neo-vm.yaml && ! grep -q macaddress /mnt/v-root/etc/netplan/01-neo-vm.yaml"
			check "--fix-netplan: netplan file is 0600, cloud-init network config disabled" bash -c "test \$(stat -c %a /mnt/v-root/etc/netplan/01-neo-vm.yaml) = 600 && grep -q disabled /mnt/v-root/etc/cloud/cloud.cfg.d/99-disable-network-config.cfg"
		else
			check "netplan is left as it was without --fix-netplan" test -e /mnt/v-root/etc/netplan/00-installer-config.yaml -a ! -e /mnt/v-root/etc/netplan/01-neo-vm.yaml
		fi
		umount /mnt/v-root
	else
		bad "mount the LV of the image"
	fi
	env LVM_SYSTEM_DIR="$cfg" lvm lvchange -q -an "$VG/$LVN"
	img_detach || bad "detach the image"
	rm -f "$copy"
	lvchange -q -ay "$VG/$LVN" && src_up || bad "bring the source back up"
	return "$fail"
}

# UUID, label, block size, inode count and feature set (without the state flags needs_recovery and orphan_present, which a mounted file system carries) of an ext4. The features of the
# image's file system must equal the source's, and the run must not have changed the source's superblock (SRC_FS_PROPS_BEFORE).
fs_props() {
	local tl
	tl="$(tune2fs -l "$1" 2>/dev/null)"
	echo "$(sed -n 's/^Filesystem UUID: *//p' <<<"$tl")|$(sed -n 's/^Filesystem volume name: *//p' <<<"$tl")|$(sed -n 's/^Block size: *//p' <<<"$tl")|$(sed -n 's/^Inode count: *//p' <<<"$tl")|$(sed -n 's/^Filesystem features: *//p' <<<"$tl" | tr ' ' '\n' | grep -v -e needs_recovery -e orphan_present -e '^$' | sort | tr '\n' ' ')"
}

big_md5() { md5sum /mnt/src/big.bin | cut -d' ' -f1; }

# ----- the tests -----

t_dryrun() {
	local before
	before="$(vgs --noheadings -o pv_count,lv_count "$VG" | tr -s ' ')"
	tool --dry-run --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 64M --out "$OUTD/dry.qcow2"
	check "dry run succeeds" test $? -eq 0
	sed 's/^/    | /' "$T/last.log"
	for pat in 'pvcreate --yes' 'vgextend ubuntu-vg' 'pvchange --addtag neo-disk-image' 'lvcreate --yes -s -n neo-img-snap' \
		'qemu-img create' 'qemu-nbd --connect' 'sfdisk' 'mke2fs -q -t ext4' 'rsync -aHAXS' 'tlvm pvcreate' 'tlvm vgcreate' 'tlvm lvcreate' \
		'lvremove -f ubuntu-vg/neo-img-snap' 'vgreduce ubuntu-vg' 'pvremove -y' 'qemu-nbd -d' 'mv -f' \
		'mount -o remount.*ro /mnt/src/boot$' 'mount -o remount.*rw /mnt/src/boot/efi$' 'conv=sparse,fsync' 'sync -f' \
		'e2fsck -fn' 'qemu-nbd --connect=.* --read-only --cache=none' 'rsync -aHAXc -n --itemize-changes'; do
		check "dry run prints: $pat" contains "$T/last.log" "$pat"
	done
	check "dry run: nothing changed in the VG" test "$(vgs --noheadings -o pv_count,lv_count "$VG" | tr -s ' ')" = "$before"
	check "dry run: no output files" test -z "$(ls "$OUTD")"
	check "dry run: no nbd attached" test ! -e /sys/block/nbd0/pid
	check "dry run: snap PV untouched" bash -c "! pvs $SNAPPV >/dev/null 2>&1"
	check "state clean after dry run" state_clean
}

t_refuse_vg_full() {
	tool --lv "$VG/$LVN" --out "$OUTD/x.qcow2"
	check "refused without --snap-pv" test $? -ne 0
	check "says why (unallocated space)" contains "$T/last.log" 'unallocated space'
	check "names --snap-pv" contains "$T/last.log" '\-\-snap-pv'
	tool --lv "$VG/$LVN" --snap-size 12XB --out "$OUTD/x.qcow2"
	check "refused: --snap-size is not a size" test $? -ne 0
	check "says so" contains "$T/last.log" 'is not a size'
	check "state clean" state_clean
}

# A loop (or nbd, device-mapper) device is not a physical disk: refused as --snap-pv. (tool() allows it for the other tests.)
t_refuse_loop_snappv() {
	bash "$TOOL" --yes --lv "$VG/$LVN" --snap-pv "$SNAPPV" --snap-size 64M --out "$OUTD/x.qcow2" >"$T/last.log" 2>&1
	check "refused: a loop device as --snap-pv" test $? -ne 0
	check "says it is not a physical disk" contains "$T/last.log" 'not a physical disk'
	check "state clean" state_clean
}

# A byte of a file flips in the written image (hook inside the tool, size and times kept): the content check must catch it,
# the run fails, nothing is published, the source is back to its original state.
t_corrupt() {
	NEO_DISK_IMAGE_TEST_CORRUPT=root.txt tool --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 64M --out "$OUTD/corrupt.qcow2"
	check "run failed" test $? -ne 0
	check "the content check names the difference" contains "$T/last.log" 'differs from the snapshot'
	check "rsync's itemized line for root.txt is shown" contains "$T/last.log" 'root.txt'
	check "nothing was published" test -z "$(ls "$OUTD")"
	check "state clean" state_clean
}

# A process that has /boot open for writing (apt, update-initramfs): the raw copy would not be a point in time, so the run
# stops before it changes anything.
t_refuse_boot_busy() {
	exec 8>>/mnt/src/boot/held.txt
	tool --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 64M --out "$OUTD/x.qcow2"
	check "refused: /boot has a file open for writing" test $? -ne 0
	check "says it could not remount read-only" contains "$T/last.log" 'could not remount /mnt/src/boot read-only'
	check "points to the apt timers" contains "$T/last.log" 'unattended-upgrades'
	exec 8>&-
	rm -f /mnt/src/boot/held.txt
	check "state clean (nothing changed, /boot and the ESP read-write)" state_clean
}

t_refuse_signature() {
	mkfs.ext4 -q -F "$SNAPPV"
	tool --lv "$VG/$LVN" --snap-pv "$SNAPPV" --out "$OUTD/x.qcow2"
	check "refused when the snap PV has a file system" test $? -ne 0
	check "mentions --wipe-snap-pv" contains "$T/last.log" '\-\-wipe-snap-pv'
	check "the file system on it is untouched" test "$(blkid -p -s TYPE -o value "$SNAPPV")" = ext4
	wipefs -a "$SNAPPV" >/dev/null
	check "state clean" state_clean
}

t_refuse_out_on_source() {
	tool --lv "$VG/$LVN" --snap-pv "$SNAPPV" --out /mnt/src/x.qcow2
	check "refused: output on the source disk" test $? -ne 0
	check "says it is on the disk being copied" contains "$T/last.log" 'disk that is being copied'
	check "prints the NFS mount hint" contains "$T/last.log" 'vers=3,proto=tcp,nolock'
	tool --lv "$VG/$LVN" --snap-pv "$SNAPPV" --out /nonexistent/x.qcow2
	check "refused: output directory missing" test $? -ne 0
	check "missing directory also prints the NFS hint" contains "$T/last.log" 'vers=3,proto=tcp,nolock'
	check "state clean" state_clean
}

t_refuse_non_lvm() {
	# the VM's own root is /dev/vda, ext4: not LVM
	tool --mode live --out "$OUTD/x.qcow2"
	check "refused: root is not on LVM" test $? -ne 0
	check "explains that live consistency is not possible" contains "$T/last.log" 'not possible'
	check "points to cold mode" contains "$T/last.log" '\-\-mode cold'
	check "state clean" state_clean
}

t_refuse_cold_mounted() {
	tool --mode cold --lv "$VG/$LVN" --out "$OUTD/x.qcow2"
	check "refused: cold mode with the LV mounted" test $? -ne 0
	check "says it is mounted" contains "$T/last.log" 'is mounted'
	check "state clean" state_clean
}

# Starts the tool in the background (own session), waits until it copies the root LV. Sets TPID.
start_slow() { # args...
	NEO_DISK_IMAGE_ALLOW_LOOP=1 setsid bash "$TOOL" --yes --rate-limit 8M "$@" >"$T/last.log" 2>&1 &
	TPID=$!
	wait_for 150 contains "$T/last.log" "copying $VG/$LVN" || { echo "    the tool never reached the root copy:"; tail -n 15 "$T/last.log"; return 1; }
}

t_live() {
	local out="$OUTD/live.qcow2" pre rc post
	mkfs.ext4 -q -F "$SNAPPV" # a stale file system: needs --wipe-snap-pv
	# the modules are not loaded on a stock Ubuntu: the tool loads them itself and records it
	modprobe -r nbd dm_snapshot 2>/dev/null
	check "dm_snapshot and nbd are unloaded before the run" test ! -d /sys/module/dm_snapshot -a ! -d /sys/module/nbd
	echo before >/mnt/src/before.txt
	rm -f /mnt/src/after.txt
	sync
	pre="$(big_md5)"
	start_slow --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 64M --out "$out" || { bad "start"; return; }
	# writes after the snapshot, into a region the slow copy has not reached yet
	dd if=/dev/urandom of=/mnt/src/big.bin bs=1M count=10 seek=40 conv=notrunc status=none
	echo after >/mnt/src/after.txt
	sync
	post="$(big_md5)"
	wait "$TPID"
	rc=$?
	check "tool succeeded" test "$rc" -eq 0
	[ "$rc" -eq 0 ] || tail -n 20 "$T/last.log"
	check "the write during the copy changed big.bin on the source" test "$pre" != "$post"
	check "source LV has the new write" test -e /mnt/src/after.txt
	check "the tool loaded dm_snapshot" test -d /sys/module/dm_snapshot
	# the kernel rounds max_part=16 up to 31 (partitions per device = 2^n - 1)
	check "the tool loaded nbd with max_part=16 (shows as 31)" test "$(cat /sys/module/nbd/parameters/max_part 2>&1)" -ge 16
	check "manifest records the loaded modules" contains "$out.manifest.txt" 'loaded by the tool and left loaded: dm_snapshot nbd'
	check "a NAS directory with open permissions is warned about, not changed" contains "$T/last.log" "has mode 755: other users can enter it"
	check "log reports the snapshot peak" contains "$T/last.log" 'snapshot peaked at'
	check "root was copied file by file with rsync" contains "$T/last.log" 'file by file.* with rsync'
	check "state clean after live run" state_clean
	verify_lvm_image "$out" "$pre" absent
	sed 's/^/    | /' "$out.manifest.txt"
	rm -f /mnt/src/after.txt "$out"*
}

t_cold() {
	local out="$OUTD/cold.qcow2" md5 rc
	echo before >/mnt/src/before.txt
	echo after >/mnt/src/after.txt
	sync
	md5="$(big_md5)"
	src_down
	lvchange -q -an "$VG/$LVN"
	tool --mode cold --src-disk "$SRC" --out "$out"
	rc=$?
	check "tool succeeded (cold, VG inactive)" test "$rc" -eq 0
	[ "$rc" -eq 0 ] || tail -n 20 "$T/last.log"
	check "the LV is inactive again" test "$(lvs --noheadings -o lv_attr "$VG/$LVN" | tr -d ' ' | cut -c5)" = - ||
		{ echo "    attr: $(lvs --noheadings -o lv_attr "$VG/$LVN"); dm: $(dmsetup ls | tr '\n' ' '); tool log:"; sed 's/^/    | /' "$T/last.log"; }
	check "no snapshot was taken" not_contains "$T/last.log" neo-img-snap
	src_up || bad "bring the source up"
	check "source file system unchanged" test "$(big_md5)" = "$md5"
	check "state clean after cold run" state_clean
	verify_lvm_image "$out" "$md5" present
	rm -f /mnt/src/after.txt "$out"*
}

t_plain() {
	local out="$OUTD/plain.qcow2" rc
	tool --mode live --src-disk "$PLAINDISK" --out "$out"
	check "plain disk: live mode refused" test $? -ne 0
	tool --mode cold --src-disk "$PLAINDISK" --out "$out"
	rc=$?
	check "plain disk: cold copy succeeded" test "$rc" -eq 0
	[ "$rc" -eq 0 ] || tail -n 20 "$T/last.log"
	cp "$out" "$T/plain-copy.qcow2"
	if img_attach "$T/plain-copy.qcow2" 2; then
		check "plain: same partition GUIDs" test "$(uuids "$NB")" = "$(uuids "$PLAINDISK")"
		mkdir -p /mnt/p
		mount "${NB}p2" /mnt/p && check "plain: marker in the copy of the root partition" test "$(cat /mnt/p/plain.txt)" = plain-marker
		umount /mnt/p 2>/dev/null
		img_detach
	else
		bad "attach the plain image"
	fi
	rm -f "$T/plain-copy.qcow2" "$out"*
	check "state clean" state_clean
}

t_term() {
	start_slow --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 64M --out "$OUTD/term.qcow2" || { bad "start"; return; }
	check "snapshot exists while it runs" quiet lvs "$VG/neo-img-snap"
	check "nbd is attached while it runs" nbd_attached
	sleep 2
	kill -TERM "$TPID"
	wait "$TPID"
	check "tool stopped with a failure status" test $? -ne 0
	check "state clean after SIGTERM" state_clean
	check "no output files" test -z "$(ls "$OUTD")"
}

# Aborting while something (a shell in the snapshot mount) keeps the snapshot busy: each unmount is retried, the snapshot
# and the temporary PV are removed once the holder lets go, and the machine ends up in its original state.
t_busy() {
	local mp holder
	start_slow --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 64M --out "$OUTD/busy.qcow2" || { bad "start"; return; }
	mp="$(findmnt -rno TARGET | grep '^/run/neo-disk-image\..*/src$' | head -n1)"
	check "the snapshot is mounted by the file copy" test -n "$mp"
	(cd "$mp" && exec sleep 12) &
	holder=$!
	sleep 1
	kill -TERM "$TPID"
	wait "$TPID"
	check "tool stopped with a failure status" test $? -ne 0
	check "it said the mount was busy and was retried" contains "$T/last.log" 'is busy; retrying'
	wait "$holder" 2>/dev/null
	check "state clean after an abort with a busy snapshot mount" state_clean
	check "no output files" test -z "$(ls "$OUTD")"
}

t_kill() {
	local out="$OUTD/kill.qcow2" rc pre
	echo before >/mnt/src/before.txt
	rm -f /mnt/src/after.txt
	sync
	pre="$(big_md5)"
	start_slow --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 64M --out "$out" || { bad "start"; return; }
	sleep 2
	kill -9 -- "-$TPID"
	wait "$TPID" 2>/dev/null
	sleep 1
	# a hard crash leaves the leftovers behind: that is what the re-run has to clean up
	check "leftover: snapshot" quiet lvs "$VG/neo-img-snap"
	check "leftover: temporary PV in the VG" test "$(vgs --noheadings -o pv_count "$VG" | tr -d ' ')" = 2
	check "leftover: nbd still attached" nbd_attached
	check "leftover: snapshot and new root still mounted by the file copy" test "$(findmnt -rn | grep -c '^/run/neo-disk-image\.')" -eq 2
	check "leftover: partial file" test -e "$out.partial"
	check "leftover: the orphaned rsync still runs (its own process group survives the kill)" pgrep -f '/run/neo-disk-image\.[A-Za-z0-9]+/(src|dst)'
	# a dry run in this state must plan the clean-up instead of dying at "already a PV", and must change nothing
	tool --dry-run --lv "$VG/$LVN" --snap-pv "$SNAPPV" --snap-size 64M --out "$out"
	check "dry run after a crash succeeds" test $? -eq 0 || tail -n 15 "$T/last.log"
	check "dry run after a crash: stop the old copy and remove snapshot and temporary PV" bash -c "grep -q '^+ kill ' $T/last.log && grep -q 'lvremove -f ubuntu-vg/neo-img-snap' $T/last.log && grep -q 'pvremove -y' $T/last.log"
	check "dry run after a crash changed nothing" bash -c "lvs ubuntu-vg/neo-img-snap >/dev/null 2>&1 && test \$(vgs --noheadings -o pv_count ubuntu-vg | tr -d ' ') = 2 && test -e $out.partial"
	tool --lv "$VG/$LVN" --snap-pv "$SNAPPV" --snap-size 64M --out "$out"
	rc=$?
	check "re-run succeeded" test "$rc" -eq 0
	[ "$rc" -eq 0 ] || tail -n 25 "$T/last.log"
	check "re-run said it cleaned up" contains "$T/last.log" 'leftovers of an earlier run cleaned up'
	check "state clean after the re-run" state_clean
	verify_lvm_image "$out" "$pre" absent
	rm -f "$out"*
}

t_overflow() {
	local rc
	start_slow --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 12M --out "$OUTD/ovf.qcow2" || { bad "start"; return; }
	dd if=/dev/urandom of=/mnt/src/churn.bin bs=1M count=40 status=none
	sync
	wait "$TPID"
	rc=$?
	check "tool failed when the snapshot overflowed" test "$rc" -ne 0
	check "says the snapshot is full" contains "$T/last.log" 'snapshot'
	check "tells to use a bigger --snap-size" contains "$T/last.log" 'bigger --snap-size'
	rm -f /mnt/src/churn.bin
	sync
	check "state clean after the overflow" state_clean
	check "no image left" test -z "$(ls "$OUTD")"
}

# The output location fills up during the copy (a full NAS): write errors must fail the run, publish nothing and leave the
# source as it was. The filler is a fallocate, which takes the room without writing to the tmpfs behind the loop device.
t_nospace() {
	local lo avail
	truncate -s 1400M "$T/small.img"
	lo="$(losetup --find --show "$T/small.img")"
	mkfs.ext4 -q -F "$lo"
	mkdir -p /mnt/small
	mount "$lo" /mnt/small
	start_slow --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 64M --out /mnt/small/ns.qcow2 || { bad "start"; umount /mnt/small; losetup -d "$lo"; return; }
	sleep 3
	avail="$(df -Pk /mnt/small | awk 'NR == 2 { print $4 }')"
	fallocate -l $(((avail - 6144) * 1024)) /mnt/small/filler
	wait "$TPID"
	check "tool failed when the output location filled up" test $? -ne 0
	check "nothing was published" test "$(ls /mnt/small | tr '\n' ' ')" = "filler lost+found "
	check "state clean after the write error" state_clean
	umount /mnt/small
	losetup -d "$lo"
	rm -f "$T/small.img"
}

t_monitor() {
	local rc
	start_slow --lv "$VG/$LVN" --snap-pv "$SNAPPV" --wipe-snap-pv --snap-size 40M --out "$OUTD/mon.qcow2" || { bad "start"; return; }
	dd if=/dev/urandom of=/mnt/src/churn.bin bs=1M count=37 status=none
	sync
	wait "$TPID"
	rc=$?
	check "tool aborted at the snapshot limit" test "$rc" -ne 0
	check "message names the fill level" grep -Eq "snapshot of $VG/$LVN is [0-9]+% full" "$T/last.log"
	rm -f /mnt/src/churn.bin
	sync
	check "state clean after the abort" state_clean
	check "no image left" test -z "$(ls "$OUTD")"
}

# The fallbacks: block copy of the whole LV, and the tar pipe instead of rsync. Live, no rate limit.
copy_variant() { # name option log-pattern
	local out="$OUTD/$1.qcow2" pre rc
	echo before >/mnt/src/before.txt
	rm -f /mnt/src/after.txt
	sync
	pre="$(big_md5)"
	# shellcheck disable=SC2086
	tool --lv "$VG/$LVN" --snap-pv "$SNAPPV" --snap-size 64M $2 --out "$out"
	rc=$?
	check "tool succeeded with $2" test "$rc" -eq 0
	[ "$rc" -eq 0 ] || tail -n 25 "$T/last.log"
	check "log says how the root was copied" contains "$T/last.log" "$3"
	check "state clean" state_clean
	verify_lvm_image "$out" "$pre" absent
	[ -z "${CV_POST:-}" ] || "$CV_POST" "$out"
	rm -f "$out"*
}
t_blockcopy() {
	EXPECT_COPY=block copy_variant blockcopy --block-copy 'block by block'
}
t_tar() { FIXNET=1 copy_variant tar "--use-tar --fix-netplan" 'file by file.* with tar'; }
# Also: the read-back falls back to cached reads when --cache=none is refused; that is warned about and written in the manifest.
cv_post_compress() { # image: runs inside copy_variant, before the files are removed
	check "compressed image: no error in the log" not_contains "$T/last.log" 'error:'
	check "cache=none fallback is warned about" contains "$T/last.log" 'cache=none failed here'
	check "cache=none fallback is in the manifest" contains "$1.manifest.txt" 'WARNING: qemu-nbd --cache=none failed here'
}
t_compress() {
	CV_POST=cv_post_compress NEO_DISK_IMAGE_TEST_NO_DIRECT=1 copy_variant compress --compress 'compressing (second pass)'
}

inner() {
	local names=("$@") t
	[ "${NEO_DISK_IMAGE_TEST_VM:-}" = 1 ] || { echo "refusing: --inner does real LVM work and must run inside the test VM" >&2; exit 2; }
	[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 2; }
	[ "${#names[@]}" -gt 0 ] || read -ra names <<<"$ALL_TESTS"
	# Stock Ubuntu mounts /run (and /tmp) nosuid,nodev,noexec. The tool must work with that: no device nodes, no loop-mounted
	# file systems and no executables under them. (The tests themselves run from the 9p share and /var/tmp.)
	mount -o remount,nosuid,nodev,noexec /run || { echo "cannot remount /run" >&2; exit 2; }
	mount -o remount,nosuid,nodev,noexec /tmp || { echo "cannot remount /tmp" >&2; exit 2; }
	findmnt -no OPTIONS /run | grep -q nodev || { echo "/run is not nodev" >&2; exit 2; }
	trap fixture_down EXIT
	fixture_up
	for t in "${names[@]}"; do
		echo "== $t"
		"t_$t" || bad "$t returned failure"
	done
	echo
	echo "passed: $PASS, failed: $FAIL"
	[ "$FAIL" -eq 0 ]
}

case "${1:-}" in
--inner)
	shift
	inner "$@"
	;;
*) outer "$@" ;;
esac
