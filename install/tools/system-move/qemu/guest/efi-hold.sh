#!/bin/bash
# Harness only. Makes the move wait at one call of efibootmgr, so that a power cut can be placed between two of its writes (the move prints a step line BEFORE the work
# of the step, and the next line comes after it: a cut that is timed from the log alone lands after the step or in no step at all).
#   efi-hold.sh ITEM n    the call with -n (BootNext) waits 90 s, once
#   efi-hold.sh ITEM o    the call with -o (BootOrder) waits 90 s, once
#   efi-hold.sh ITEM B    the call with -B (delete an entry) waits 90 s, once
#   efi-hold.sh ITEM off  the shim is gone
# The shim is /usr/local/sbin/efibootmgr (first in the PATH of root); it calls the real efibootmgr, looked up in a PATH without the shim's own folder.
# (The M5_ variables are for the unit test.)
set -eu
shim="${M5_SHIM_DIR:-/usr/local/sbin}/efibootmgr"
flag="${M5_HOLD_FILE:-/run/m5-hold-efi}"
real_path="${M5_EFI_PATH:-/usr/sbin:/usr/bin:/sbin:/bin}"
case "${2:?n|o|B|off}" in
off)
	rm -f "$shim" "$flag"
	echo "CHECK INFO efi-hold off"
	;;
n | o | B)
	{
		printf '#!/bin/sh\nf="%s"\np="%s"\n' "$flag" "$real_path"
		cat <<'EOS'
if [ -f "$f" ]; then
	w="$(cat "$f")"
	for a in "$@"; do
		if [ "$a" = "-$w" ]; then
			rm -f "$f"
			sleep 90
		fi
	done
fi
exec env PATH="$p" efibootmgr "$@"
EOS
	} >"$shim"
	chmod 0755 "$shim"
	printf '%s' "$2" >"$flag"
	# on the disk before the cut: an empty shim would answer 0 and do nothing
	sync
	echo "CHECK INFO efi-hold: the first efibootmgr call with -$2 waits 90 s"
	;;
*) exit 2 ;;
esac
