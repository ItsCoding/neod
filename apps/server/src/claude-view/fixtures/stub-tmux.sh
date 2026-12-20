#!/bin/sh
# A stub `tmux` for the unit tests of the fixed tmux programs (tmux-scripts.ts). Used as `tmux` on PATH with STUB_DIR and STUB_ID set.
#   - Every call appends its argv, joined by spaces, as one line to $STUB_DIR/log. `load-buffer` also appends its standard input
#     as `<<` followed by the text.
#   - display-message answers "<mode> <pane pid>" ($STUB_DIR/mode) for the format with the pane pid, "<server pid> neo-<id> <pane pid>"
#     for the format with the session name (the pane check of every program), and the mode alone otherwise. The pane pid is
#     $STUB_PANE_PID (default 4242, or the file $STUB_DIR/pane-pid; load-buffer moves $STUB_DIR/pane-pid-after-load onto it: a pane that
#     changed between two checks), the server pid $STUB_SERVER (default 777). $STUB_DIR/fail-paste makes paste-buffer fail.
#   - capture-pane answers $STUB_DIR/screen.
#   - paste-buffer puts the buffer's first line behind the first line of the screen that starts with the prompt marker; when
#     $STUB_DIR/dialog-on-paste exists, that file becomes the screen instead (a dialog that opened during the paste).
#   - send-keys ... Enter empties that prompt line; when $STUB_DIR/transcript-path exists, a user record with the pasted text is
#     appended to the file it names.
#   - delete-buffer is only logged. A -t target other than the pane $STUB_PANE (default %3): exits 1 (an unknown pane): the programs
#     never aim at the session or its active pane.
d=${STUB_DIR:?}
# the pane pid: $STUB_DIR/pane-pid when it exists (a test changes it mid-run), else $STUB_PANE_PID, else 4242
if [ -f "$d/pane-pid" ]; then pp=$(cat "$d/pane-pid"); else pp=${STUB_PANE_PID:-4242}; fi
printf '%s\n' "$*" >>"$d/log"
cmd=
target=
buf=
fmt=
prev=
for a in "$@"; do
	case $prev in
	-t) target=$a;;
	-b) buf=$a;;
	esac
	case $a in
	-u|-L|neo|-p|-d|-r|-e|-l|-q|-) ;;
	*) [ -z "$cmd" ] && case $a in load-buffer|paste-buffer|delete-buffer|display-message|capture-pane|send-keys) cmd=$a;; esac;;
	esac
	[ "$cmd" = display-message ] && fmt=$a
	prev=$a
done
if [ -n "$target" ] && [ "$target" != "${STUB_PANE:-%3}" ]; then
	echo "can't find pane: $target" >&2
	exit 1
fi
# the first line that starts with the prompt marker, colour codes ignored
ESC=$(printf '\033')
prompt_line() { sed "s/$ESC\[[0-9;]*m//g" "$d/screen" | sed -n '/^❯/{=;q;}'; }
case $cmd in
load-buffer)
	[ -f "$d/pane-pid-after-load" ] && mv "$d/pane-pid-after-load" "$d/pane-pid"
	[ -f "$d/fg-after-load" ] && mv "$d/fg-after-load" "$d/fg"
	cat >"$d/buf-$buf"
	{ printf '<<'; cat "$d/buf-$buf"; printf '\n'; } >>"$d/log"
	;;
paste-buffer)
	[ -f "$d/fail-paste" ] && exit 1
	if [ -f "$d/dialog-on-paste" ]; then
		cp "$d/dialog-on-paste" "$d/screen"
	else
		n=$(prompt_line)
		first=$(head -n 1 "$d/buf-$buf")
		if [ -n "$n" ]; then
			awk -v n="$n" -v t="$first" 'NR==n{print "❯ " t; next} {print}' "$d/screen" >"$d/screen.new" && mv "$d/screen.new" "$d/screen"
		fi
	fi
	cp "$d/buf-$buf" "$d/last-pasted"
	rm -f "$d/buf-$buf"
	;;
delete-buffer) ;;
display-message)
	case $fmt in
	*session_name*) echo "${STUB_SERVER:-777} neo-${STUB_ID:?} $pp";;
	*pane_pid*) echo "$(cat "$d/mode") $pp";;
	*) cat "$d/mode";;
	esac
	;;
capture-pane) cat "$d/screen";;
send-keys)
	case " $* " in
	*" Enter "*)
		n=$(prompt_line)
		if [ -n "$n" ]; then
			awk -v n="$n" 'NR==n{print "❯ "; next} {print}' "$d/screen" >"$d/screen.new" && mv "$d/screen.new" "$d/screen"
		fi
		if [ -f "$d/transcript-path" ] && [ -f "$d/last-pasted" ]; then
			esc=$(sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' "$d/last-pasted" | awk 'BEGIN{ORS=""} NR>1{print "\\n"} {print}')
			printf '{"parentUuid":null,"isSidechain":false,"promptId":"p-stub","type":"user","message":{"role":"user","content":"%s"},"uuid":"u-stub-%s","timestamp":"2026-01-01T10:00:00.000Z","userType":"external","entrypoint":"cli","cwd":"/work/demo","sessionId":"%s","version":"2.1.349","promptSource":"typed","origin":{"kind":"human"}}\n' \
				"$esc" "$$" "$(cat "$d/session-id" 2>/dev/null)" >>"$(cat "$d/transcript-path")"
		fi
		rm -f "$d/last-pasted"
		;;
	esac
	;;
esac
exit 0
