# shellcheck shell=bash disable=SC2034
# Stage 63: drives (Disk > Drives). First, on a panel and on a second box, smartmontools, which reads the health of a drive; the
# rest is for the panel only. It mounts a small tmpfs on /media/neo (install/units/media-neo.mount: root 0755, nosuid, nodev,
# noexec), the folder neo-helper mounts removable drives below (one folder per drive, made and removed by the helper). A tmpfs, so
# that the folders, which are named after the drives' labels, never reach the root disk and none outlives a reboot. Then it makes
# sure the programs that change a drive are there:
#   mkfs.ext4 (e2fsprogs) and sfdisk (fdisk)  to make an ext4 file system and a partition table (a Debian 13 has both, a minimal
#                                              image or a container may not)
#   mkfs.exfat (exfatprogs), mkfs.vfat (dosfstools)  to format a drive for other computers
#   nvme (nvme-cli)                            the format of an old NVMe system disk after a system move; without it the erase uses
#                                              discards and zeros only
#   efibootmgr                                 deletes the "neod old disk" firmware entry after that erase; only on a host that boots
#                                              by UEFI (there is no /sys/firmware/efi on a BIOS host, where there is no entry to delete)
#   xfs_repair (xfsprogs)                      the read only check of an xfs disk before it becomes a data disk with its files
# Then /srv/disks with the mount folders of data disks (disk1 to disk8), immutable while nothing is mounted on them.
# All of them are OPTIONAL parts: when one cannot be installed (no network, a mirror that is down) this stage logs it and goes on, and
# Disk > Drives offers only what is there (the helper refuses a format or a partition whose program is missing, and says which
# package gives it). Nothing here mounts or formats anything: the helper does that when the owner asks (a format and a partition
# always with the sign-in confirmation).

# smartmontools: `drive.health` of neo-helper runs /usr/sbin/smartctl. Optional like the tools below: when it cannot be installed
# this logs it and goes on, and Disk > Drives says that the tool is missing. Installing it starts Debian's smartd, which watches
# every drive and mails root: neod switches that service off where neod brought the package. A smartmontools that was there before
# is not touched.
if [ ! -x /usr/sbin/smartctl ]; then
	smart_unit_state="$(systemctl show -p LoadState --value smartmontools.service 2>/dev/null || true)"
	log "installing smartmontools (optional: Disk > Drives reads the health of the drives with it)"
	DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
	if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends smartmontools >/dev/null 2>&1; then
		log "drives: smartmontools could not be installed; Disk > Drives shows no drive health until it is (run the installer again)"
	fi
	if [ "$smart_unit_state" != loaded ] &&
		[ "$(systemctl show -p LoadState --value smartmontools.service 2>/dev/null || true)" = loaded ]; then
		systemctl disable --now smartmontools.service >/dev/null 2>&1 ||
			log "drives: smartd could not be switched off (systemctl disable --now smartmontools.service)"
	fi
fi
if neo_is_worker; then
	return 0
fi

NEO_MEDIA_ROOT=/media/neo
drives_changed=0

# /media is a plain folder on Debian server installs; /media/neo is neo's own and must be root's, not writable by anyone else:
# the helper checks that before it makes a mount point there. The folder on the root disk is only the place the tmpfs goes on; a
# folder an older neo left there (one per drive, empty) is taken away, as long as nothing is mounted on it.
if ! mountpoint -q "$NEO_MEDIA_ROOT" 2>/dev/null; then
	if [ ! -d "$NEO_MEDIA_ROOT" ] || [ "$(stat -c '%a %U:%G' "$NEO_MEDIA_ROOT")" != "755 root:root" ]; then
		install -d -m 0755 -o root -g root "$NEO_MEDIA_ROOT"
		drives_changed=1
	fi
	for drives_old in "$NEO_MEDIA_ROOT"/*/; do
		[ -d "$drives_old" ] && rmdir "$drives_old" 2>/dev/null || true
	done
fi

# The tmpfs: the unit is named after its path (systemd's rule). It is enabled for every boot and started now, unless a drive is
# mounted below /media/neo at this moment (a tmpfs on top would hide it): then it is only enabled, and nothing starts it until the
# next boot (neo-helper.service orders itself After= the mount unit and does not require or want it, so the helper cannot start it
# either). While it waits, the marker below tells the helper that a /media/neo that is not a tmpfs is expected (it then checks only
# that the folder is root's). The marker is on /run, so it is gone after the reboot that brings the tmpfs.
drives_unit=media-neo.mount
drives_marker=/run/neo-media-tmpfs-deferred
if ! cmp -s "$HERE/units/$drives_unit" "$NEO_SYSTEMD_DIR/$drives_unit"; then
	install -m 0644 -o root -g root "$HERE/units/$drives_unit" "$NEO_SYSTEMD_DIR/$drives_unit"
	systemctl daemon-reload
	log "installed $drives_unit"
	drives_changed=1
fi
systemctl enable --quiet "$drives_unit"
if ! mountpoint -q "$NEO_MEDIA_ROOT" 2>/dev/null; then
	if findmnt -rn -o TARGET | grep -q "^$NEO_MEDIA_ROOT/"; then
		install -m 0644 -o root -g root /dev/null "$drives_marker"
		log "drives: a drive is mounted below $NEO_MEDIA_ROOT; the tmpfs there is not mounted now and nothing starts it before the next boot (or eject the drive and run install.sh again); until then Disk > Drives keeps using the plain folder"
	elif systemctl start "$drives_unit"; then
		rm -f "$drives_marker"
		drives_changed=1
	else
		# a marker of an earlier run (a drive was mounted then) must not outlive what it says: no tmpfs and no drive below means the
		# helper would take label-named folders on the root disk for expected, where the state lock keeps nothing readable
		rm -f "$drives_marker"
		log "drives: $drives_unit did not start; Disk > Drives cannot mount a drive until it does (systemctl status $drives_unit)"
	fi
else
	rm -f "$drives_marker"
fi

# Data disks: the root of the slot folders disk1 to disk8. Root's, so that nobody else can make or swap one.
NEO_DATA_DISKS_ROOT=/srv/disks
if [ ! -d "$NEO_DATA_DISKS_ROOT" ] || [ "$(stat -c '%a %U:%G' "$NEO_DATA_DISKS_ROOT")" != "755 root:root" ]; then
	install -d -m 0755 -o root -g root "$NEO_DATA_DISKS_ROOT"
	drives_changed=1
fi
# The eight folders are made here, once, and protected (immutable): neo-helper never changes them. In a mount namespace of its
# own, so that the folder under a mounted disk is what gets protected (tools/data-disk-folders.sh).
data_disks_said=""
if ! data_disks_said="$(unshare --mount --propagation private -- bash "$HERE/tools/data-disk-folders.sh" make "$NEO_DATA_DISKS_ROOT" 2>&1)"; then
	log "drives: the folders for data disks could not be protected on this system disk, so Disk > Drives will not add a data disk"
fi
if [ -n "$data_disks_said" ]; then
	while read -r drives_line; do log "drives: $drives_line"; done <<<"$data_disks_said"
	drives_changed=1
fi

# "<program> <package>": the program is looked for in the places the helper runs them from (/usr/sbin first).
drives_tools=("mkfs.ext4 e2fsprogs" "sfdisk fdisk" "mkfs.exfat exfatprogs" "mkfs.vfat dosfstools" "nvme nvme-cli" "xfs_repair xfsprogs")
if [ -d /sys/firmware/efi ]; then
	drives_tools+=("efibootmgr efibootmgr")
fi
drives_missing=()
for drives_tool in "${drives_tools[@]}"; do
	read -r drives_bin drives_pkg <<<"$drives_tool"
	if [ ! -x "/usr/sbin/$drives_bin" ] && ! command -v "$drives_bin" >/dev/null 2>&1; then
		drives_missing+=("$drives_pkg")
	fi
done
if [ "${#drives_missing[@]}" -gt 0 ]; then
	log "installing ${drives_missing[*]} (optional: Disk > Drives needs them to partition, format and erase an old system disk)"
	drives_updated=0
	for drives_pkg in "${drives_missing[@]}"; do
		if [ "$drives_updated" -eq 0 ]; then
			DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
			drives_updated=1
		fi
		if DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$drives_pkg" >/dev/null 2>&1; then
			drives_changed=1
		else
			log "drives: $drives_pkg could not be installed; Disk > Drives will not offer what it gives until it is (apt-get install $drives_pkg)"
		fi
	done
fi

if [ "$drives_changed" -eq 0 ]; then
	log "drives: no change"
else
	# A helper that is running was started before the tmpfs (or without /media/neo in its sandbox: the unit names
	# them with a leading "-" so that it starts without them): the next request must start a fresh one.
	systemctl stop neo-helper.service 2>/dev/null || true
fi
