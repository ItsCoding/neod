#!/usr/bin/env bash
# Starts and stops the "NUC" VM of the QEMU harness: Debian 13 amd64 under TCG (no KVM on an Apple-silicon Mac), UEFI (edk2-x86_64-code.fd), a main disk
# (SATA-like /dev/sda via virtio-scsi) and a separate USB disk (xhci usb-storage, /dev/sdb, lsblk TRAN=usb), user-mode networking with ssh and the
# lock page forwarded to localhost.
#
#   run.sh start NAME --disk FILE [--usb FILE] [--usb2 FILE] [--iso FILE] [--boot-iso] [--direct-iso] [--seed] [--extra FILE]... [--smp N] [--mem MB]
#                     [--ssh-port N] [--https-port N] [--http-port N] [--fresh-vars] [--lan listen:PORT|connect:PORT] [--lan-mac MAC] [--sata]
#   --sata (or NEO_QEMU_SATA=1): the main disk is a SATA SSD (q35 AHCI, ide-hd) instead of a virtio-scsi disk, as the NUC's M.2 SATA disk is
#   --nvme FILE: a second disk as an NVMe SSD (serial NEOMOVE000002, bootindex 2: the new system disk of a move). FILE must be under $NEO_QEMU_CACHE
#   --fwd HOSTPORT:GUESTPORT: one more forward from 127.0.0.1:HOSTPORT to the guest's 10.0.2.15:GUESTPORT (e.g. the unlock environment's ssh, 2224:2222); repeatable
#   --no-main: start without the main (SATA) disk, so that the machine can only boot from the NVMe disk (--disk is then not needed)
#   --vars FILE: use FILE (under $NEO_QEMU_CACHE) as the UEFI variable store; a file that does not exist yet is made empty from the template.
#                A new FILE after a run simulates an NVRAM reset (all boot entries gone)
#   run.sh stop NAME [--wait S]      clean ACPI power off, killed after S seconds (default 180)
#   run.sh kill NAME                 SIGKILL: the power cut of the scenarios
#   run.sh status NAME               prints running or stopped
#   run.sh qmp NAME COMMAND [JSON]   one QMP command (e.g. screendump needs {"filename":"..."})
#   run.sh screenshot NAME FILE.png
#   run.sh wait-ssh NAME [S]         waits until ssh answers (default 1500 s: TCG boots slowly)
#   run.sh wait-log NAME REGEX [S]   waits until the serial log shows REGEX
#   run.sh clean NAME                forgets the run folder (not the disks)
#
# --direct-iso boots the ISO's own kernel and initrd (extracted with bsdtar) with the console on the serial port, which the scripted live runs use (the
# live user has no usable login on the serial line, so the scripted boot stops in rescue.target with a root shell on ttyS0: SYSTEMD_SULOGIN_FORCE);
# --boot-iso boots the ISO through its bootloader (UEFI, as a stick would), for the item 93 boot check.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"

cmd="${1:-}"
[ -n "$cmd" ] || die "usage: run.sh start|stop|kill|status|qmp|screenshot|wait-ssh|wait-log|clean NAME ..."
shift || true
NAME="${1:-}"
[ -n "$NAME" ] || die "a VM name is needed"
shift || true
D="$(vm_dir "$NAME")"

pid_of() { cat "$D/pid" 2>/dev/null || true; }
running() {
	local p
	p="$(pid_of)"
	[ -n "$p" ] && kill -0 "$p" 2>/dev/null
}

qmp() { # json lines...
	{
		printf '{"execute":"qmp_capabilities"}\n'
		for l in "$@"; do printf '%s\n' "$l"; done
		sleep 2
	} | nc -w 20 -U "$D/qmp.sock"
}

start() {
	local hot="" lan="" lan_mac=52:54:00:77:00:02 usb2="" disk="" usb="" iso="" boot_iso=0 direct=0 seed=0 smp=4 mem=4096 ssh_port=2222 https_port=8443 http_port=8080 fresh=0 extras=() sata="${NEO_QEMU_SATA:-0}" nvme="" no_main=0 vars="" fwds=""
	while [ $# -gt 0 ]; do
		case "$1" in
		--sata) sata=1; shift ;;
		--no-sata) sata=0; shift ;;
		--disk) disk="${2:?}"; shift 2 ;;
		--nvme) nvme="${2:?}"; shift 2 ;;
		--no-main) no_main=1; shift ;;
		--vars) vars="${2:?}"; shift 2 ;;
		--fwd) [[ "${2:-}" =~ ^[0-9]{1,5}:[0-9]{1,5}$ ]] || die "--fwd needs HOSTPORT:GUESTPORT (numbers), got: ${2:-}"; fwds="$fwds,hostfwd=tcp:127.0.0.1:${2%%:*}-10.0.2.15:${2##*:}"; shift 2 ;;
		--usb) usb="${2:?}"; shift 2 ;;
		--usb2) usb2="${2:?}"; shift 2 ;;
		--hot) hot="${2:?}"; shift 2 ;;
		--iso) iso="${2:?}"; shift 2 ;;
		--boot-iso) boot_iso=1; shift ;;
		--direct-iso) direct=1; shift ;;
		--seed) seed=1; shift ;;
		--extra) extras+=("${2:?}"); shift 2 ;;
		--smp) smp="${2:?}"; shift 2 ;;
		--mem) mem="${2:?}"; shift 2 ;;
		--ssh-port) ssh_port="${2:?}"; shift 2 ;;
		--https-port) https_port="${2:?}"; shift 2 ;;
		--http-port) http_port="${2:?}"; shift 2 ;;
		--fresh-vars) fresh=1; shift ;;
		--lan) lan="${2:?}"; shift 2 ;;
		--lan-mac) lan_mac="${2:?}"; shift 2 ;;
		*) die "unknown option $1" ;;
		esac
	done
	if [ "$no_main" = 1 ]; then
		[ -n "$nvme" ] || die "--no-main needs --nvme FILE (the machine would have no disk at all)"
		[ -z "$disk" ] || die "--no-main and --disk exclude each other"
	else
		[ -f "$disk" ] || die "--disk FILE is needed (a qcow2 file under $QC)"
	fi
	if [ -n "$nvme" ]; then
		case "$nvme" in */../* | */..) die "the nvme disk path must not contain .." ;; "$QC"/*) ;; *) die "the nvme disk must be under $QC" ;; esac
		[ -f "$nvme" ] || die "--nvme FILE does not exist: $nvme"
	fi
	if [ -n "$vars" ]; then
		case "$vars" in */../* | */..) die "the vars file path must not contain .." ;; "$QC"/*) ;; *) die "the vars file must be under $QC" ;; esac
	fi
	# The main disk: virtio-scsi (the default) or, with --sata (or NEO_QEMU_SATA=1), a SATA SSD on the q35 AHCI controller like the NUC's M.2 SATA disk
	# (E3b review 14: /dev/sda, rotation_rate 1 = SSD, TRIM with a 512 byte granularity; no NVMe anywhere)
	local main_dev bi d0opts="discard=unmap,detect-zeroes=unmap"
	bi="$([ "$boot_iso" = 1 ] && printf 2 || printf 1)"
	# bootindex makes OVMF put these devices first in BootOrder at EVERY start of QEMU (it rewrites the variable from the fw_cfg boot order): the firmware's own
	# entries, which the move changes (BootNext, BootOrder), would then not decide any cold start. NEO_QEMU_NO_BOOTINDEX=1 leaves them out (the two-disk proof).
	local bi_opt=",bootindex=$bi" nvme_bi=",bootindex=2"
	if [ "${NEO_QEMU_NO_BOOTINDEX:-}" = 1 ]; then bi_opt=""; nvme_bi=""; fi
	if [ "$sata" = 1 ]; then
		main_dev=(-device "ide-hd,drive=d0,bus=ide.0,serial=NEOSSD000001,rotation_rate=1,discard_granularity=512${bi_opt}")
		# The NUC's SSD says DISC-ZERO 0: a TRIM is accepted and may leave the old bytes readable. QEMU must not be kinder than that, or fstrim would zero the deleted
		# blocks by itself and the raw scan would prove nothing about the scrub (the first SATA run without this showed 0 leaks for a conversion WITHOUT a scrub). So TRIM is
		# ignored; zero writes are detected and stored as zero clusters, so the disk image does not grow with the zero fills.
		d0opts="discard=ignore,detect-zeroes=on"
	else
		main_dev=(-device "scsi-hd,drive=d0,bus=scsi0.0,scsi-id=0,serial=NEOSSD000001${bi_opt}")
	fi
	[ "$no_main" = 1 ] || case "$disk" in "$QC"/*) ;; *) die "the disk must be under $QC" ;; esac
	[ -z "$usb" ] || case "$usb" in "$QC"/*) ;; *) die "the usb disk must be under $QC" ;; esac
	! running || die "$NAME is already running"
	qc_footprint_check
	mkdir -p "$D"
	if [ -n "$vars" ]; then
		[ -f "$vars" ] || cp "$QC/OVMF_VARS.template.fd" "$vars"
	else
		[ "$fresh" = 0 ] && [ -f "$D/vars.fd" ] || cp "$QC/OVMF_VARS.template.fd" "$D/vars.fd"
		vars="$D/vars.fd"
	fi
	rm -f "$D/qmp.sock" "$D/pid"
	printf '%s' "$ssh_port" >"$D/ssh-port"
	local args=(
		-name "neo-$NAME"
		-machine q35 -accel "$(qc_accel)" -cpu max -smp "$smp" -m "$mem"
		-drive "if=pflash,format=raw,unit=0,readonly=on,file=$QEMU_SHARE/edk2-x86_64-code.fd"
		-drive "if=pflash,format=raw,unit=1,file=$vars"
		-device virtio-scsi-pci,id=scsi0
		-netdev "user,id=n0,hostfwd=tcp:127.0.0.1:$ssh_port-:22,hostfwd=tcp:127.0.0.1:$https_port-10.0.2.15:443,hostfwd=tcp:127.0.0.1:$http_port-10.0.2.15:8080$fwds"
		-device virtio-net-pci,netdev=n0
		-device VGA
		-display none
		-qmp "unix:$D/qmp.sock,server=on,wait=off"
		-chardev "socket,id=ser0,host=127.0.0.1,port=$((ssh_port + 1000)),server=on,wait=off,logfile=$D/serial.log,logappend=on"
		-serial chardev:ser0
		-pidfile "$D/pid"
		-daemonize
	)
	if [ "$no_main" = 0 ]; then
		args+=(-drive "if=none,id=d0,file=$disk,format=qcow2,$d0opts" "${main_dev[@]}")
	fi
	if [ -n "$nvme" ]; then
		# the new system disk of a move (an NVMe SSD, as the NUC's new 1 TB disk is); it boots second, after the main disk
		args+=(-drive "if=none,id=n0,file=$nvme,format=qcow2,discard=unmap,detect-zeroes=unmap"
			-device "nvme,drive=n0,serial=NEOMOVE000002${nvme_bi}")
	fi
	if [ -n "$lan" ]; then
		# a second NIC joined to the other VM by a socket (listen:PORT on one side, connect:PORT on the other): the "NAS" segment 192.168.77.0/24
		args+=(-netdev "socket,id=lan,${lan%%:*}=127.0.0.1:${lan##*:}" -device "virtio-net-pci,netdev=lan,mac=$lan_mac")
	fi
	if [ -n "$usb" ]; then
		args+=(-device qemu-xhci,id=xhci
			-drive "if=none,id=u0,file=$usb,format=qcow2,discard=unmap"
			-device usb-storage,bus=xhci.0,drive=u0,serial=NEOUSB000001,removable=on)
	fi
	if [ -n "$usb2" ]; then
		args+=(-drive "if=none,id=u1,file=$usb2,format=qcow2,discard=unmap"
			-device usb-storage,bus=xhci.0,drive=u1,serial=NEOUSB000002,removable=on)
	fi
	if [ -n "$iso" ]; then
		args+=(-drive "if=none,id=c0,file=$iso,format=raw,media=cdrom,readonly=on"
			-device "scsi-cd,drive=c0,bus=scsi0.0,scsi-id=1,bootindex=$([ "$boot_iso" = 1 ] && printf 1 || printf 3)")
	fi
	if [ -n "$hot" ]; then
		args+=(-drive "if=none,id=h0,file=$hot,format=raw,media=cdrom,readonly=on"
			-device scsi-cd,drive=h0,bus=scsi0.0,scsi-id=4)
	fi
	if [ "$seed" = 1 ]; then
		args+=(-drive "if=none,id=s0,file=$QC/seed.iso,format=raw,media=cdrom,readonly=on"
			-device scsi-cd,drive=s0,bus=scsi0.0,scsi-id=2)
	fi
	if [ "$direct" = 1 ]; then
		[ -n "$iso" ] || die "--direct-iso needs --iso"
		local kd="$QC/iso/kernel"
		mkdir -p "$kd"
		if [ ! -f "$kd/vmlinuz" ] || [ "$iso" -nt "$kd/vmlinuz" ]; then
			rm -rf "${kd:?}"/*
			bsdtar -xf "$iso" -C "$kd" 'live/vmlinuz' 'live/initrd.img'
			mv "$kd/live/vmlinuz" "$kd/vmlinuz"
			mv "$kd/live/initrd.img" "$kd/initrd"
			rmdir "$kd/live"
		fi
		args+=(-kernel "$kd/vmlinuz" -initrd "$kd/initrd" -append "boot=live components console=ttyS0,115200 console=tty0 systemd.show_status=0 systemd.unit=rescue.target systemd.setenv=SYSTEMD_SULOGIN_FORCE=1")
	fi
	local i=0
	for e in "${extras[@]+"${extras[@]}"}"; do
		i=$((i + 1))
		args+=(-drive "if=none,id=x$i,file=$e,format=qcow2,discard=unmap" -device "scsi-hd,drive=x$i,bus=scsi0.0,scsi-id=$((i + 2)),serial=NEOEXTRA00000$i")
	done
	say "starting $NAME ($(qc_accel_name), $smp CPUs, $mem MB, ssh 127.0.0.1:$ssh_port, lock page 127.0.0.1:$https_port)"
	: >"$D/serial.log"
	qemu-system-x86_64 "${args[@]}"
	date +%s >"$D/started"
}

stop() {
	local wait_s=180
	[ "${1:-}" != --wait ] || wait_s="${2:?}"
	running || { say "$NAME is not running"; return 0; }
	qmp '{"execute":"system_powerdown"}' >/dev/null 2>&1 || true
	local t=0
	while running && [ "$t" -lt "$wait_s" ]; do
		sleep 3
		t=$((t + 3))
		# a guest that was still booting when the first request came ignores it: ask again every half minute
		if [ $((t % 30)) -eq 0 ] && running; then qmp '{"execute":"system_powerdown"}' >/dev/null 2>&1 || true; fi
	done
	if running; then
		say "$NAME did not power off within $wait_s s: killed"
		kill -9 "$(pid_of)" || true
	fi
	say "$NAME stopped after $t s"
}

case "$cmd" in
start) start "$@" ;;
stop) stop "$@" ;;
kill)
	running || die "$NAME is not running"
	kill -9 "$(pid_of)"
	sleep 1
	say "$NAME killed (power cut)"
	;;
status) if running; then echo running; else echo stopped; fi ;;
qmp)
	c="${1:?}"
	j="${2:-}"
	if [ -n "$j" ]; then qmp "{\"execute\":\"$c\",\"arguments\":$j}"; else qmp "{\"execute\":\"$c\"}"; fi
	;;
screenshot)
	f="${1:?}"
	qmp "{\"execute\":\"screendump\",\"arguments\":{\"filename\":\"$D/shot.ppm\"}}" >/dev/null
	if command -v sips >/dev/null 2>&1; then
		sips -s format png "$D/shot.ppm" --out "$f" >/dev/null
	elif command -v convert >/dev/null 2>&1; then
		convert "$D/shot.ppm" "$f"
	else
		cp "$D/shot.ppm" "${f%.png}.ppm"
	fi
	;;
wait-ssh)
	limit="${1:-1500}"
	t=0
	until vm_ssh "$NAME" true >/dev/null 2>&1; do
		running || die "$NAME died while waiting for ssh"
		[ "$t" -lt "$limit" ] || die "no ssh from $NAME after $limit s"
		sleep 5
		t=$((t + 5))
	done
	say "ssh answered after $t s"
	;;
wait-log)
	re="${1:?}"
	limit="${2:-600}"
	t=0
	until grep -aEq "$re" "$D/serial.log"; do
		running || die "$NAME died while waiting for $re"
		[ "$t" -lt "$limit" ] || die "no '$re' on the serial console after $limit s"
		sleep 3
		t=$((t + 3))
	done
	say "console showed '$re' after $t s"
	;;
clean) rm -rf "$D" ;;
*) die "unknown command $cmd" ;;
esac
