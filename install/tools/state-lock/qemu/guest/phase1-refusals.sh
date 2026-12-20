#!/bin/bash
# Item 90 (phase 1 half): every refusal of prepare-usb.sh that needs no password typed, on the booted old-layout host (the USB disk /dev/sdb holds the LUKS copy of an
# earlier phase 1). Nothing may change: the first MiB of /dev/sdb and its blkid are hashed before and after. Prints CHECK lines; $TOOLS is the folder with the scripts.
set -u
TOOLS="${TOOLS:-/home/user/neo/install/tools/state-lock}"
USB=/dev/sdb
h() { { blkid -p "$USB" 2>&1; dd if="$USB" bs=1M count=1 status=none | sha256sum; } | sha256sum | cut -c1-16; }
before="$(h)"
refuses() { # name expected-text command...
	local name="$1" want="$2" out rc
	shift 2
	out="$("$@" 2>&1 </dev/null)"
	rc=$?
	if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -qiE -- "$want"; then
		pass 90 "prepare-usb.sh refuses $name: $(printf '%s' "$out" | grep -iE -- "$want" | head -1 | cut -c1-170)"
	else
		fail 90 "prepare-usb.sh $name: rc=$rc, output: $(printf '%s' "$out" | tail -2 | tr '\n' '|' | cut -c1-300)"
	fi
}
P="bash $TOOLS/prepare-usb.sh"
refuses "no arguments" "usage" $P
refuses "a partition as --usb" "whole disk" $P --usb /dev/sda1
refuses "a disk that is not on the USB bus (the host's own disk)" "not on the USB bus|root file system" $P --usb /dev/sda
refuses "a device that does not exist" "not a block device|does not exist|no such" $P --usb /dev/sdz
refuses "NEO_CONV_* test overrides in a real run" "NEO_CONV_ROOT is set" env NEO_CONV_ROOT=/tmp $P --usb "$USB"
refuses "a non-root caller" "root" sudo -u user bash "$TOOLS/prepare-usb.sh" --usb "$USB"
refuses "a USB disk that already holds a LUKS copy (no --refresh)" "already a LUKS volume" $P --usb "$USB"
out="$(printf '%s\n' 'a wrong password for the volume' 'stop neo' | $P --usb "$USB" --refresh 2>&1)"
rc=$?
if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -qi "did not open"; then pass 90 "prepare-usb.sh --refresh with a wrong password: refused ('did not open'), nothing changed"; else fail 90 "wrong password with --refresh: rc=$rc $(printf '%s' "$out" | tail -2 | tr '\n' '|' | cut -c1-300)"; fi
pw='dry run password one 2026'
printf '%s' "$pw" | cryptsetup open --key-file=- "$USB" neo-staging && refuses "an already open staging mapper" "already open" $P --usb "$USB" --refresh
cryptsetup close neo-staging 2>/dev/null
after="$(h)"
expect_eq 90 "the USB disk is unchanged by all of these refusals" "$before" "$after"
