#!/bin/bash
# D10: which of the disk's passwords open the volume now (run as root on the encrypted host, neod up). The password files are in /home/user (0600, put there by the scenario).
#   d10-check.sh ITEM before|after
set -u
step="${2:?before|after}"
dev="$(cryptsetup status neo-root 2>/dev/null | sed -n 's/^ *device: *//p')"
[ -b "$dev" ] || { fail D10 "no device for the open volume neo-root"; exit 0; }
# the password files end in a newline; a typed password does not, and cryptsetup takes a key file byte for byte
tp() { head -n 1 "$1" | tr -d '\n' | cryptsetup open --test-passphrase --key-file=- "$dev" >/dev/null 2>&1; }
old=/home/user/m5-oldpw
new=/home/user/m5-newpw
if [ "$step" = before ]; then
	tp "$old" && pass D10 "before: the old password opens the volume" || fail D10 "before: the old password does not open the volume"
	tp "$new" && fail D10 "before: the new password already opens the volume" || pass D10 "before: the new password does not open it yet"
else
	tp "$new" && pass D10 "after neo-unlock passwd: the new password opens the volume" || fail D10 "after neo-unlock passwd: the new password does not open the volume"
	tp "$old" && fail D10 "after neo-unlock passwd: the old password still opens the volume" || pass D10 "after neo-unlock passwd: the old password no longer opens it"
fi
