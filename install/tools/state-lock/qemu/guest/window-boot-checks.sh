#!/bin/bash
# Items 126, 142 (second half), 139: the NUC's own disk booted INSIDE THE WINDOW (the conversion stopped in step 3 or 4: the state is gone from the root, the marker and the hold-back
# are there). neo, Docker, libvirtd and containerd must not start (their condition fails), prepare-usb.sh --refresh and copy.sh must refuse, and the host stays reachable by ssh.
# $TOOLS: the folder with phase 1's scripts (default /tmp/inst/tools/state-lock: /home is a state path and is empty in the window, put the install folder there first). Prints CHECK lines.
set -u
TOOLS="${TOOLS:-/tmp/inst/tools/state-lock}"
if [ -e /etc/neo/conversion-window ]; then pass 126 "the root carries /etc/neo/conversion-window"; else fail 126 "no marker on the root"; fi
for u in neo docker containerd libvirtd; do
	st="$(systemctl is-active $u 2>/dev/null)"
	case "$st" in inactive | failed) pass 126 "$u is $st in the window" ;; *) fail 126 "$u is $st in the window" ;; esac
	why="$(systemctl status $u --no-pager 2>&1 | grep -iE 'condition' | head -1 | sed 's/^ *//' | cut -c1-160)"
	info 126 "$u: ${why:-no condition line}"
done
info 126 "running services: $(systemctl list-units --type=service --state=running --no-legend --plain | awk '{ print $1 }' | tr '\n' ' ')"
info 126 "listeners: $(ss -H -ltn | awk '{ print $4 }' | tr '\n' ' ')"
refuses() { # command...
	local out rc
	out="$("$@" 2>&1 </dev/null)"
	rc=$?
	if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -qiE "window|marker|conversion"; then
		pass 126 "$* refuses on the held-back root: $(printf '%s' "$out" | grep -iE 'window|marker|conversion' | head -1 | cut -c1-200)"
	else
		fail 126 "$*: rc=$rc $(printf '%s' "$out" | tail -2 | tr '\n' '|' | cut -c1-240)"
	fi
}
refuses bash "$TOOLS/prepare-usb.sh" --usb /dev/sdb --refresh
refuses bash "$TOOLS/prepare-usb.sh" --usb /dev/sdb
refuses bash "$TOOLS/copy.sh" --staging /mnt/neo-staging
for d in /var/lib/neo /var/lib/docker /srv/stacks /var/lib/libvirt; do
	n="$(find "$d" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l)"
	info 126 "$d holds $n entries on the root"
done
