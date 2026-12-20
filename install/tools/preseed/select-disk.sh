#!/bin/sh
# Runs inside the Debian installer (busybox ash) as partman/early_command: BEFORE partman has been told what to do.
# Resolves the disk the tool recorded (by its /dev/disk/by-id name, or, if the installer has no such link, by the
# recorded model, size and serial), re-checks it, and only then points partman-auto at it. The kernel name (sda, sdb ...)
# is never trusted: the installer's kernel may number the disks differently from the running system.
#
# Every check that fails ends in abort(): a message on the consoles, then a reboot. Nothing that could write to a disk
# has run yet at that point, and the one-shot GRUB entry is used up, so the machine comes back up in the old system.
#
# NEO_CANARY=1 (prepare --canary): after every check has passed (the snapshot included), report that in the firmware's
# NVRAM and reboot instead of partitioning.
#
# The watchdog of early.sh keeps running after this script. It stops when the target disk looks written to (the checksums
# of the first MiB of the disk and of each partition, taken here, differ; or /target is mounted), so a stall between this
# step and the first write still ends in a reboot into the old system. To keep its deadline from falling into the middle of
# partitioning, this script refuses to go on when less than MIN_LEFT seconds of the watchdog's time are left.
. /neo/env
. /neo/snap.sh
# NEO_SYSROOT only exists for the tests (a fake /sys, /dev and efivars); the installer never sets it
R="${NEO_SYSROOT:-}"
MIN_LEFT=180

LOG=/var/log/neo-select-disk.log
say() {
	echo "neo-reinstall: $*" >>"$LOG"
	echo "neo-reinstall: $*" 2>/dev/null >/dev/console
	echo "neo-reinstall: $*" 2>/dev/null >/dev/tty1
	logger -t neo-reinstall "$*" 2>/dev/null
}
reboot_now() {
	reboot -f || echo b >/proc/sysrq-trigger
	sleep 600
	exit 1
}
abort() {
	say "ABORT: $*"
	# A second pass of the installer's early steps can get here after partman has already written (an earlier pass took
	# the snapshot). A reboot then would not bring back the old system, and "nothing was written" would be a lie.
	if snap_changed; then
		say "The target disk has ALREADY been written to by an earlier step of this installer run: NOT rebooting, the watchdog is stopped. This needs a screen, a keyboard and a Debian netinst stick."
		exit 1
	fi
	say "Nothing was written to any disk. Rebooting into the old system in 30 s."
	sleep 30
	reboot_now
}

# model as udev spells it in /dev/disk/by-id: spaces and other odd characters become underscores
model_key() { echo "$1" | sed 's/[^A-Za-z0-9._-]/_/g; s/__*/_/g; s/^_//; s/_$//'; }

disk_bytes() { echo $(($(cat "$R/sys/block/$1/size") * 512)); }

# The serial number of disk $1 as far as the installer can tell (empty if it cannot): udev's database, the sysfs
# attribute (virtio, NVMe), or the SCSI/ATA VPD page 0x80 (SATA).
disk_serial() {
	s=''
	if [ -z "$R" ] && command -v udevadm >/dev/null 2>&1; then
		s="$(udevadm info --query=property --name="/dev/$1" 2>/dev/null | sed -n 's/^ID_SERIAL_SHORT=//p' | head -n 1)"
	fi
	if [ -z "$s" ] && [ -r "$R/sys/block/$1/device/serial" ]; then
		s="$(cat "$R/sys/block/$1/device/serial")"
	fi
	if [ -z "$s" ] && [ -r "$R/sys/block/$1/device/vpd_pg80" ]; then
		s="$(tail -c +5 "$R/sys/block/$1/device/vpd_pg80" | tr -d '\000 \n')"
	fi
	echo "$s" | tr -d ' \n'
}

# 0 when the disk $1 (a kernel name) passes every check
disk_ok() {
	d="$1"
	[ -d "$R/sys/block/$d" ] || return 1
	[ "$(cat "$R/sys/block/$d/removable" 2>/dev/null)" = 0 ] || { say "$d is removable"; return 1; }
	case "$(readlink -f "$R/sys/block/$d" 2>/dev/null)" in
	*/usb*) say "$d is on the USB bus"; return 1 ;;
	esac
	[ "$(disk_bytes "$d")" = "$NEO_DISK_BYTES" ] || { say "$d has $(disk_bytes "$d") bytes, expected $NEO_DISK_BYTES"; return 1; }
	if [ -n "$NEO_DISK_MODEL" ] && [ -r "$R/sys/block/$d/device/model" ]; then
		m="$(model_key "$(cat "$R/sys/block/$d/device/model")")"
		[ "$m" = "$NEO_DISK_MODEL" ] || { say "$d has model '$m', expected '$NEO_DISK_MODEL'"; return 1; }
	fi
	if [ -n "$NEO_DISK_SERIAL" ]; then
		sn="$(disk_serial "$d")"
		if [ -n "$sn" ] && [ "$sn" != "$NEO_DISK_SERIAL" ]; then
			say "$d has serial '$sn', expected '$NEO_DISK_SERIAL'"
			return 1
		fi
		if [ -z "$sn" ] && [ "$by" = model ]; then
			say "cannot read the serial number of $d, and without the by-id name that is the only proof it is the right disk"
			return 1
		fi
	fi
	return 0
}

say "looking for the target disk $NEO_DISK_BYID ($NEO_DISK_BYTES bytes, model $NEO_DISK_MODEL, serial $NEO_DISK_SERIAL)"
cand=''
by=id
if [ -L "$R/dev/disk/by-id/$NEO_DISK_BYID" ]; then
	t="$(readlink -f "$R/dev/disk/by-id/$NEO_DISK_BYID" 2>/dev/null)"
	cand="${t##*/}"
	say "by-id link resolves to $cand"
else
	by=model
	say "the installer has no /dev/disk/by-id/$NEO_DISK_BYID; matching by model, size and serial"
	found=0
	for p in "$R"/sys/block/*; do
		n="${p##*/}"
		case "$n" in loop* | ram* | sr* | fd* | md* | dm-* | zram* | nbd*) continue ;; esac
		[ -r "$p/device/model" ] || continue
		[ "$(model_key "$(cat "$p/device/model")")" = "$NEO_DISK_MODEL" ] || continue
		[ "$(disk_bytes "$n")" = "$NEO_DISK_BYTES" ] || continue
		found=$((found + 1))
		cand="$n"
	done
	[ "$found" = 1 ] || abort "found $found disks with model $NEO_DISK_MODEL and $NEO_DISK_BYTES bytes (need exactly one)"
fi
[ -n "$cand" ] || abort "target disk not found"
disk_ok "$cand" || abort "disk $cand failed the safety checks"

if [ -s "$SNAP_FILE" ] && snap_changed; then
	# A second pass of this early step (the installer may run it again) after partman has already written: the old snapshot
	# stays (a new one would re-arm the watchdog against a half-written disk), the time check does not apply any more.
	say "the target disk has already been written to by an earlier pass of the installer; the first snapshot is kept, the watchdog stays stopped, and the watchdog time is not checked again"
else
	# The watchdog of early.sh counts from the start of the installer. Partman may write within a minute or two of this
	# point; the watchdog must not be able to fire in the middle of that, so there has to be time left for it to see the
	# first write (and stop) first. No start time means early.sh never ran: there is no watchdog to worry about.
	if [ -s /tmp/neo-watchdog.start ]; then
		read -r wd_start </tmp/neo-watchdog.start
		read -r up _rest </proc/uptime
		left=$((wd_start + NEO_WATCHDOG_SEC - ${up%%.*}))
		say "watchdog: $left s left of $NEO_WATCHDOG_SEC s"
		[ "$left" -ge "$MIN_LEFT" ] || abort "only $left s are left of the watchdog's $NEO_WATCHDOG_SEC s (at least $MIN_LEFT s are needed so that its deadline cannot fall into the partitioning): the installer was too slow (network or mirror)"
	else
		say "watchdog: no start time (early.sh did not run); no deadline to keep"
	fi

	# Remember what the first MiB of the target disk and of each of its partitions look like, so that the watchdog of
	# early.sh can tell when the disk has been touched and then stops (a reboot in the middle of partitioning would be the
	# worst case). Without a usable snapshot the watchdog could not tell, so that is a refusal, in the canary too.
	snap_raw="$(snap_take "$cand")"
	echo "$snap_raw" | sed -n 's/^# //p' | while read -r skipped; do say "snapshot: $skipped"; done
	snap="$(echo "$snap_raw" | grep -v '^# ')"
	disk_sum="$(echo "$snap" | head -n 1 | cut -d' ' -f2)"
	if [ -z "$disk_sum" ] || [ "$disk_sum" = "$EMPTY_MD5" ] || [ "${#disk_sum}" -ne 32 ]; then
		abort "the snapshot of the start of /dev/$cand is empty or unreadable (md5sum: '$disk_sum'): the watchdog could not tell when the disk is written to"
	fi
	echo "$snap" >"$SNAP_FILE"
	say "snapshot: $(echo "$snap" | wc -l) devices (the disk and its partitions); the start of /dev/$cand has md5 $disk_sum"
fi

if [ "$NEO_CANARY" = 1 ]; then
	# a variable in the firmware's NVRAM (not on any disk) that the old system can read: proves this point was reached
	ev="$R/sys/firmware/efi/efivars"
	if [ -d "$ev" ]; then
		# the tests use a fake directory (no mount there)
		if [ -z "$R" ]; then grep -q ' efivarfs ' /proc/mounts 2>/dev/null || mount -t efivarfs efivarfs "$ev" 2>/dev/null; fi
		printf '\007\000\000\000canary-ok disk=%s by=%s snap=ok host=%s' "$cand" "$by" "$NEO_HOSTNAME" >"$ev/NeoCanary-$NEO_CANARY_GUID" 2>/dev/null ||
			say "could not write the canary variable (the old system will not be able to tell)"
	fi
	say "CANARY OK: network, mirror, the disk checks and the watchdog snapshot work; /dev/$cand is the target. Nothing was written to any disk."
	say "Rebooting into the old system in 20 s."
	sleep 20
	reboot_now
fi

say "target disk is /dev/$cand; all other disks are left alone"
debconf-set partman-auto/disk "/dev/$cand"
debconf-set grub-installer/bootdev "/dev/$cand"
exit 0
