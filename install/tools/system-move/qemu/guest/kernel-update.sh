#!/bin/bash
# E8 and E9: a kernel package install on the finished encrypted host (run in the guest as root, neod up). The same kernel package is reinstalled: its
# postinst runs update-initramfs, the post-update hook (neo-preboot check) and the kernel hook (pin), exactly as a real kernel update does.
#   kernel-update.sh ITEM e8       the happy case: the new image passes `check`, the pin points to the kernel, `check.json` says ok
#   kernel-update.sh ITEM e9       broken input: /etc/neo/preboot/authorized_keys is gone while the package installs: the hook must fail, the old image stay,
#                             check.json show the problem, the pin stay, Home show the critical item and the reboot button refuse
# Afterwards the scenario reboots the host (systemctl reboot, bypassing the button) and unlocks it again: that is the "next boot still unlocks".
set -u
mode="${2:?e8|e9}"
ver="$(uname -r)"
pkg="$(dpkg -S "/boot/vmlinuz-$ver" 2>/dev/null | head -n 1 | cut -d: -f1)"
img="/boot/initrd.img-$ver"
API=(/opt/neo/node/bin/node /root/harness/neoapi.mjs)
PBD=/etc/neo/preboot
item=E8
[ "$mode" = e9 ] && item=E9
[ -n "$pkg" ] || { fail "$item" "no package owns /boot/vmlinuz-$ver"; exit 0; }
sum() { sha256sum "$1" 2>/dev/null | cut -c1-16; }
saved() { grub-editenv list 2>/dev/null | sed -n 's/^saved_entry=//p'; }
before_img="$(sum "$img")"
before_saved="$(saved)"
before_pinned="$(cat /var/lib/neo-preboot/pinned 2>/dev/null)"
info "$item" "kernel $ver, package $pkg, image $before_img, saved_entry '$before_saved', pinned '$before_pinned'"
if [ "$mode" = e9 ]; then
	cp -p "$PBD/authorized_keys" /var/tmp/e9-authorized_keys.keep
	rm -f "$PBD/authorized_keys"
fi
log="$(DEBIAN_FRONTEND=noninteractive apt-get install -y --reinstall "$pkg" 2>&1)"
code=$?
printf '%s\n' "$log" | tail -n 25 | sed 's/^/APT /'
info "$item" "apt-get exit code $code"
after_img="$(sum "$img")"
after_saved="$(saved)"
after_pinned="$(cat /var/lib/neo-preboot/pinned 2>/dev/null)"
check="$(cat /var/lib/neo-preboot/check.json 2>/dev/null)"
info "$item" "after: image $after_img, saved_entry '$after_saved', pinned '$after_pinned'"
info "$item" "check.json: $(printf '%s' "$check" | tr -d '\n' | head -c 600)"
if [ "$mode" = e8 ]; then
	[ "$before_img" != "$after_img" ] && pass E8 "the image was rebuilt ($before_img -> $after_img)" || fail E8 "the image is the same as before ($after_img): no rebuild happened"
	expect_match E8 "check.json says the kernel's image is ok" '"ok": *true' "$check"
	[ -n "$after_pinned" ] && pass E8 "pinned: $after_pinned" || fail E8 "nothing is pinned"
	lsinitramfs "$img" 2>/dev/null | grep -q 'neo-preboot' && pass E8 "the new image holds the unlock program (lsinitramfs)" || fail E8 "the new image has no neo-preboot files"
else
	[ "$code" != 0 ] && pass E9 "the install reported the failed hook (apt exit $code)" || info E9 "apt-get exited 0: the failing hook did not fail the package install (it must never block an update)"
	[ "$before_img" = "$after_img" ] && pass E9 "the old image was kept (unchanged $after_img)" || fail E9 "the image changed ($before_img -> $after_img) although its input was broken"
	expect_eq E9 "the GRUB saved entry stays" "$before_saved" "$after_saved"
	expect_eq E9 "the pin stays on the old kernel" "$before_pinned" "$after_pinned"
	expect_match E9 "check.json shows the failed build" '"kernel":"unlock-build","ok":false' "$check"
	"${API[@]}" login "an owner password for the dry runs" >/dev/null 2>&1 || fail E9 "neoapi login failed"
	# Home reads the status once a minute
	n=0
	att=""
	until printf '%s' "$att" | grep -q 'preboot-build-failed' || [ "$n" -ge 30 ]; do
		sleep 5
		n=$((n + 1))
		att="$("${API[@]}" query attention.list 2>&1 | head -c 6000)"
	done
	info E9 "attention.list after $((n * 5)) s: $(printf '%s' "$att" | tr '\n' ' ' | head -c 500)"
	expect_match E9 "Home shows that building the unlock environment failed" 'preboot-build-failed' "$att"
	imp="$("${API[@]}" query updates.apt.rebootImpact 2>&1 | head -c 1500)"
	info E9 "rebootImpact: $(printf '%s' "$imp" | tr '\n' ' ' | head -c 400)"
	rb="$("${API[@]}" mutate updates.apt.reboot '{"confirm":"reboot"}' 2>&1 | head -c 800)"
	info E9 "the reboot button says: $(printf '%s' "$rb" | tr '\n' ' ' | head -c 300)"
	expect_match E9 "the reboot button refuses and says why" 'Building the unlock environment failed \(an authorized ssh key\)' "$rb"
	# the keys come back after the scenario's reboot test, in kernel-update.sh e9-restore
fi
