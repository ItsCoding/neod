#!/bin/bash
# Harness only. Makes one call of a program wait, so that a power cut lands inside a step that is over in a second (P2, P3): the move prints a step line
# BEFORE the work of the step, and a cut that is timed from the log alone lands after the step. (efi-hold.sh does the same for efibootmgr's flags.)
#   hold.sh ITEM PROGRAM before|after [WORD|-] [NTH]
#   hold.sh ITEM PROGRAM off      the shim is gone
#     the NTH call (default 1) of PROGRAM that has WORD among its arguments (-: any call) waits, once: before the real program runs, or after it has run
# The shim is /usr/local/sbin/PROGRAM (first in the PATH of root); it calls the real program, looked up in a PATH without the shim's own folder.
# (The M5_ variables are for the unit test.)
set -eu
program="${2:?program}"
when="${3:?before|after}"
word="${4:--}"
nth="${5:-1}"
shim="${M5_SHIM_DIR:-/usr/local/sbin}/$program"
flag="${M5_HOLD_FILE:-/run/m5-hold-$program}"
real_path="${M5_REAL_PATH:-/usr/sbin:/usr/bin:/sbin:/bin}"
case "$when" in
before | after) ;;
off)
	rm -f "$shim" "$flag"
	echo "CHECK INFO hold: $program off"
	exit 0
	;;
*) exit 2 ;;
esac
{
	printf '#!/bin/sh\nf="%s"\np="%s"\nprogram="%s"\nwhen="%s"\nword="%s"\nseconds="%s"\n' "$flag" "$real_path" "$program" "$when" "$word" "${M5_HOLD_S:-90}"
	cat <<'EOS'
hold=""
match=""
[ "$word" != - ] || match=1
for a in "$@"; do
	[ "$a" != "$word" ] || match=1
done
if [ -n "$match" ] && [ -f "$f" ]; then
	n=$(($(cat "$f") - 1))
	if [ "$n" -le 0 ]; then
		rm -f "$f"
		hold=1
	else
		echo "$n" >"$f"
	fi
fi
[ -z "$hold" ] || [ "$when" != before ] || sleep "$seconds"
rc=0
env PATH="$p" "$program" "$@" || rc=$?
[ -z "$hold" ] || [ "$when" != after ] || sleep "$seconds"
exit "$rc"
EOS
} >"$shim"
chmod 0755 "$shim"
echo "$nth" >"$flag"
# on the disk before the cut: ext4 writes a new file's data late, and an empty executable runs as a script that does nothing and answers 0
sync
echo "CHECK INFO hold: call $nth of $program (word $word) waits $when it runs"
