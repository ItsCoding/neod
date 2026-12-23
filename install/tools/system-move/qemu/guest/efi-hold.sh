#!/bin/bash
# Harness only. Makes the move wait at one call of efibootmgr, so that a power cut can be placed between two of its writes (the move prints a step line BEFORE the work
# of the step, and the next line comes after it: a cut that is timed from the log alone lands after the step or in no step at all).
#   efi-hold.sh ITEM n    the call with -n (BootNext) waits 90 s, once
#   efi-hold.sh ITEM o    the call with -o (BootOrder) waits 90 s, once
#   efi-hold.sh ITEM B    the call with -B (delete an entry) waits 90 s, once
#   efi-hold.sh ITEM off  the shim is gone
# The shim is /usr/local/sbin/efibootmgr (first in the PATH of root); it calls the real /usr/sbin/efibootmgr.
set -eu
case "${2:?n|o|B|off}" in
off)
	rm -f /usr/local/sbin/efibootmgr /run/m5-hold-efi
	echo "CHECK INFO efi-hold off"
	;;
n | o | B)
	cat >/usr/local/sbin/efibootmgr <<'EOS'
#!/bin/sh
f=/run/m5-hold-efi
if [ -f "$f" ]; then
	w="$(cat "$f")"
	for a in "$@"; do
		if [ "$a" = "-$w" ]; then
			rm -f "$f"
			sleep 90
		fi
	done
fi
exec /usr/sbin/efibootmgr "$@"
EOS
	chmod 0755 /usr/local/sbin/efibootmgr
	printf '%s' "$2" >/run/m5-hold-efi
	echo "CHECK INFO efi-hold: the first efibootmgr call with -$2 waits 90 s"
	;;
*) exit 2 ;;
esac
