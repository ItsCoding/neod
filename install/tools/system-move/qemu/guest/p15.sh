#!/bin/bash
# P15 (review I1): firmware entries under the move's two labels that no longer point where they have to. Run in the guest as root on the old disk, after
# way-back --confirm (vmssh.sh puts guest/checklib.sh in front of it).
#   p15.sh ITEM plant   an entry `neod old disk` and an entry `neod new disk` on the ESP of the new disk, the one that prepare --redo replaces
#   p15.sh ITEM gone    after prepare --redo: that partition id is on no disk any more, so both entries point nowhere
#   p15.sh ITEM after   in the trial boot after the next cut-over: one `neod new disk`, on the ESP of the new disk as it is now
set -u
item="${1:?item}"
mode="${2:?plant|gone|after}"
keep=/var/tmp/p15-stale-guid

# the partition ids the entries with this label point at, space separated
entry_guids() {
	efibootmgr -v 2>/dev/null | grep -E "^Boot[0-9A-F]{4}\*? $1[[:space:]]" | grep -oiE 'GPT,[0-9a-f-]{36}' | cut -d, -f2 | tr 'A-F' 'a-f' | tr '\n' ' ' | sed 's/ $//'
}

case "$mode" in
plant)
	expect_eq "$item" "way-back --confirm left no entry 'neod new disk'" "" "$(entry_guids 'neod new disk')"
	guid="$(blkid -s PARTUUID -o value /dev/nvme0n1p1 2>/dev/null || true)"
	printf '%s' "$guid" >"$keep"
	for label in "neod old disk" "neod new disk"; do
		efibootmgr -q -c -d /dev/nvme0n1 -p 1 -L "$label" -l '\EFI\debian\shimx64.efi' || true
		n="$(entry_guids "$label" | grep -o -- "${guid:-no-partition-id}" | wc -l | tr -d ' ')"
		expect_eq "$item" "an entry '$label' points at the ESP that prepare --redo replaces" 1 "$n"
	done
	;;
gone)
	guid="$(cat "$keep" 2>/dev/null || true)"
	if [ -n "$guid" ] && ! blkid -t "PARTUUID=$guid" >/dev/null 2>&1; then
		pass "$item" "the partition of the planted entries is gone ($guid)"
	else
		fail "$item" "the partition of the planted entries is still there, or was never read ('$guid'): nothing is stale"
	fi
	info "$item" "entries before the cut-over: old disk: $(entry_guids 'neod old disk'); new disk: $(entry_guids 'neod new disk')"
	;;
after)
	new="$(blkid -s PARTUUID -o value /dev/nvme0n1p1 2>/dev/null || true)"
	expect_eq "$item" "one entry 'neod new disk', and it points at the ESP of the new disk as it is now" "${new:-no-new-ESP}" "$(entry_guids 'neod new disk')"
	;;
*) fail "$item" "unknown mode $mode" ;;
esac
