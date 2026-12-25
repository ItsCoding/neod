#!/bin/bash
# The checks on the NEW system after a move (run in the guest as root; vmssh.sh puts guest/checklib.sh in front of it). Prints CHECK PASS|FAIL <item> <text>.
#   checks-after.sh ITEM MODE PHASE [INSTALL_DIR]
#     ITEM   the matrix item the lines are filed under (P1, E1, ...)
#     MODE   plain | encrypted
#     PHASE  trial (after the first boot of the new disk, before finish) | finished (after finish)
#     INSTALL_DIR  the install/ folder of the running release (for verify.sh); default: the extracted release in /home/user/neo/install
# Items checked: the root source and its disk, fstab UUIDs, the boot entries, VMs and stacks running, verify.sh, /run/neo-preboot/opened.
set -u
item="${1:?item}"
mode="${2:?mode}"
phase="${3:?phase}"
install_dir="${4:-/home/user/neo/install}"
NEW_SERIAL=NEOMOVE000002
OLD_SERIAL=NEOSSD000001

# the disk (serial) under a block device or an opened mapping
disk_serial_of() {
	local dev="$1" s
	s="$(lsblk -no SERIAL -s "$dev" 2>/dev/null | grep -E 'NEO(MOVE|SSD)' | head -n 1 | tr -d ' ')"
	printf '%s' "$s"
}

root_src="$(findmnt -no SOURCE / | head -n 1)"
if [ "$mode" = encrypted ]; then
	expect_eq "$item" "root is the opened volume" /dev/mapper/neo-root "$root_src"
else
	expect_match "$item" "root is the plain root partition of the new disk" '^/dev/nvme0n1p3$' "$root_src"
fi
info "$item" "what lsblk says of the root: PKNAME=$(lsblk -no PKNAME "$root_src" 2>&1 | head -n 2 | tr '\n' ' ') TYPE=$(lsblk -dno TYPE "$root_src" 2>&1 | head -n 1) inverse=$(lsblk -nsrpo NAME,TYPE "$root_src" 2>&1 | tr '\n' '|')"
expect_eq "$item" "the root file system sits on the new disk (serial)" "$NEW_SERIAL" "$(disk_serial_of "$root_src")"

# every mount that is backed by a block device is on the new disk; no UUID of the old disk is mounted
bad=""
mounts=0
while read -r src tgt; do
	case "$src" in /dev/*) ;; *) continue ;; esac
	mounts=$((mounts + 1))
	s="$(disk_serial_of "$src")"
	[ "$s" = "$NEW_SERIAL" ] || bad="$bad $tgt($src,${s:-none})"
done < <(findmnt -rno SOURCE,TARGET | grep -E '^/dev/' | grep -v '^/dev/loop')
# an empty list of mounts has no wrong one in it: /, /boot and /boot/efi must have been looked at
[ "$mounts" -ge 3 ] || bad="$bad only-$mounts-mounts-listed"
expect_empty "$item" "every local mount (/, /boot, /boot/efi) is on the new disk" "$bad"

# fstab: each UUID= names a file system that exists, and none of them is on the old disk
fbad=""
grep -q '^UUID=' /etc/fstab || fbad=" no-UUID-line-in-fstab"
while read -r spec; do
	uuid="${spec#UUID=}"
	dev="$(blkid -U "$uuid" 2>/dev/null || true)"
	if [ -z "$dev" ]; then fbad="$fbad $uuid(missing)"; continue; fi
	s="$(disk_serial_of "$dev")"
	[ "$s" != "$OLD_SERIAL" ] || fbad="$fbad $uuid(old-disk)"
done < <(awk '$1 ~ /^UUID=/ { print $1 }' /etc/fstab)
expect_empty "$item" "every UUID= of /etc/fstab exists and none is on the old disk" "$fbad"

# a plain root is found by UUID, never by the old disk's PARTUUID or a device name
if [ "$mode" = plain ]; then
	expect_match "$item" "the kernel command line names the root by UUID" 'root=UUID=' "$(cat /proc/cmdline)"
fi

# the boot entries
order="$(efibootmgr 2>/dev/null | sed -n 's/^BootOrder: *//p')"
vb="$(efibootmgr -v 2>/dev/null)"
info "$item" "BootOrder: $order"
first="${order%%,*}"
first_line="$(printf '%s\n' "$vb" | grep -E "^Boot${first}[* ]" | head -n 1)"
new_esp_guid="$(blkid -s PARTUUID -o value /dev/nvme0n1p1 2>/dev/null || true)"
if [ "$phase" = finished ]; then
	expect_match "$item" "the first boot entry is debian on the NEW ESP (not the old disk's)" "^Boot${first}\\*? debian.*${new_esp_guid}" "$first_line"
	expect_empty "$item" "no boot entry 'neod new disk' is left" "$(printf '%s\n' "$vb" | grep -E 'neod new disk' || true)"
	n_deb="$(printf '%s\n' "$vb" | grep -cE '^Boot[0-9A-F]{4}\*? debian' || true)"
	expect_eq "$item" "exactly one 'debian' boot entry" 1 "$n_deb"
else
	# by the partition id, not the name: an entry of an earlier prepare or move carries the same name and points nowhere, or at another disk
	old_disk="$(lsblk -dpno NAME,SERIAL | awk -v s="$OLD_SERIAL" '$2 == s { print $1; exit }')"
	old_esp="$(lsblk -rpno NAME,PARTTYPE "${old_disk:-/dev/no-old-disk}" 2>/dev/null | awk 'tolower($2) == "c12a7328-f81f-11d2-ba4b-00a0c93ec93b" { print $1; exit }')"
	old_esp_guid="$(blkid -s PARTUUID -o value "${old_esp:-/dev/no-old-esp}" 2>/dev/null || true)"
	got="$(printf '%s\n' "$vb" | grep -E '^Boot[0-9A-F]{4}\*? neod old disk[[:space:]]' | grep -oiE 'GPT,[0-9a-f-]{36}' | cut -d, -f2 | tr 'A-F' 'a-f' | tr '\n' ' ' | sed 's/ $//')"
	expect_eq "$item" "one entry 'neod old disk', and it points at the ESP of the old disk" "${old_esp_guid:-no-old-ESP}" "$got"
fi

# VMs and stacks that were running before the move run now
run_env=/var/lib/neo-move/running.env
if [ -f "$run_env" ]; then
	vms="$(sed -n 's/^VMS=//p' "$run_env")"
	projects="$(sed -n 's/^PROJECTS=//p' "$run_env")"
	miss=""
	for v in $(printf '%s' "$vms" | tr ',' ' '); do virsh domstate "$v" 2>/dev/null | grep -q running || miss="$miss vm:$v"; done
	for p in $(printf '%s' "$projects" | tr ',' ' '); do
		[ -n "$(docker ps -q --filter "label=com.docker.compose.project=$p" 2>/dev/null)" ] || miss="$miss stack:$p"
	done
	{ [ -n "$vms" ] && [ -n "$projects" ]; } || miss="$miss running.env-names-no-VM-or-no-stack"
	expect_empty "$item" "the VMs ($vms) and stacks ($projects) that ran before run now" "$miss"
else
	info "$item" "no running.env (nothing to compare)"
fi

# verify.sh of the running release: no FAIL
if [ -f "$install_dir/verify.sh" ]; then
	# neod needs a minute after the unlock before it answers (the services start only then): up to 5 minutes, and say how long it took
	t0="$(date +%s)"
	until [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8080/healthz 2>/dev/null)" = 200 ] || [ $(($(date +%s) - t0)) -ge 300 ]; do sleep 5; done
	info "$item" "neod answered /healthz $(($(date +%s) - t0)) s after the checks began"
	bash "$install_dir/verify.sh" >/var/tmp/verify-after.log 2>&1
	rc=$?
	fails="$(grep -c 'FAIL' /var/tmp/verify-after.log || true)"
	if [ "$rc" -eq 0 ] && [ "$fails" -eq 0 ]; then
		pass "$item" "verify.sh exits 0 with no FAIL ($(grep -c 'PASS\|ok' /var/tmp/verify-after.log || true) passing lines)"
	else
		fail "$item" "verify.sh exit $rc, $fails FAIL lines: $(grep FAIL /var/tmp/verify-after.log | head -n 3 | tr '\n' '|')"
	fi
else
	fail "$item" "no verify.sh at $install_dir"
fi

if [ "$mode" = encrypted ]; then
	if [ -r /run/neo-preboot/opened ]; then
		pass "$item" "/run/neo-preboot/opened exists: $(tr -d '\n' </run/neo-preboot/opened | head -c 200)"
	else
		fail "$item" "/run/neo-preboot/opened is missing (the system was not opened by the unlock environment)"
	fi
fi

# the layout of the boot chain: /boot is its own partition (p2 of the new disk), the ESP stub searches its file system by UUID, the grub.cfg paths are
# relative to it, and the root is named by UUID
boot_src="$(findmnt -no SOURCE /boot | head -n 1)"
expect_eq "$item" "/boot is the second partition of the new disk" /dev/nvme0n1p2 "$boot_src"
boot_uuid="$(blkid -s UUID -o value /dev/nvme0n1p2 2>/dev/null || true)"
stub=/boot/efi/EFI/debian/grub.cfg
if grep -q "search.fs_uuid $boot_uuid" "$stub" 2>/dev/null; then pass "$item" "the ESP stub searches the file system of /boot by UUID ($boot_uuid)"; else fail "$item" "the ESP stub $stub does not search the /boot file system $boot_uuid: $(head -c 300 "$stub" 2>/dev/null | tr '\n' '|')"; fi
if grep -Eq '^\s*linux\s+/boot/' /boot/grub/grub.cfg 2>/dev/null; then fail "$item" "grub.cfg still has /boot/ in front of the kernel path"; else pass "$item" "grub.cfg paths are relative to the /boot partition"; fi
if [ "$phase" = finished ]; then
	expect_match "$item" "the removable fallback is on the new ESP" . "$(ls /boot/efi/EFI/BOOT/BOOTX64.EFI 2>/dev/null || true)"
fi

# the kernel hooks of the pin exist after the move (M3 gate: without them a kernel update is never pinned); the lean image setting is in the new root
if [ "$mode" = encrypted ]; then
	for h in /etc/kernel/postinst.d/zzz-neo-preboot-pin /etc/kernel/postrm.d/zzz-neo-preboot-pin; do
		if [ -x "$h" ]; then pass "$item" "$h exists and is executable"; else fail "$item" "$h is missing in the new root"; fi
	done
	[ -x /etc/initramfs/post-update.d/neo-preboot-check ] && pass "$item" "the post-update check hook exists" || fail "$item" "/etc/initramfs/post-update.d/neo-preboot-check is missing"
	info "$item" "initramfs MODULES setting: $(grep -rh '^MODULES=' /etc/initramfs-tools/initramfs.conf /etc/initramfs-tools/conf.d 2>/dev/null | tr '\n' ' ')"
	info "$item" "images: $(ls -l /boot/initrd.img-* 2>/dev/null | awk '{ printf "%s %.1f MiB; ", $9, $5 / 1048576 }')"
	if [ -r /var/lib/neo-preboot/check.json ]; then
		pinned="$(cat /var/lib/neo-preboot/pinned 2>/dev/null)"
		if [ -n "$pinned" ] && grep -F "\"kernel\":\"$pinned\",\"ok\":true" /var/lib/neo-preboot/check.json >/dev/null; then
			pass "$item" "check.json says the pinned kernel's image is ok"
		else
			fail "$item" "check.json does not say that the image of the pinned kernel '$pinned' is ok: $(head -c 300 /var/lib/neo-preboot/check.json)"
		fi
	else
		info "$item" "no /var/lib/neo-preboot/check.json yet"
	fi
fi
