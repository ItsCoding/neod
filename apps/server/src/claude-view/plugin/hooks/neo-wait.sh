#!/bin/sh
# neo-wait: an `asyncRewake` hook. It waits for a message that neo put in this session's inbox and, when one arrives, exits
# with code 2 and the message on stderr: Claude Code then wakes the session, even when it is idle, and shows the text to
# Claude as a SYSTEM REMINDER (not as a typed user prompt; it cannot run a slash command). Documented behaviour of
# asyncRewake (code.claude.com hooks, "Limitations"); NOT verified against a real session.
#
# Contract: exits 0 silently when nothing arrives or on any error; at most one waiter per session (a lock directory with the
# pid); gives up after NEO_WAIT_SECONDS (default 3500, below the hook's own timeout of 3600).
umask 077
state="${NEO_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/neo/claude}"
input=$(cat 2>/dev/null)
sid=$(printf '%s' "$input" | head -c 2048 | sed -n 's/.*"session_id" *: *"\([0-9A-Fa-f-]*\)".*/\1/p' | head -n 1)
# the session id becomes a path: only a UUID is accepted
case "$sid" in
	????????-????-????-????-????????????) ;;
	*) exit 0 ;;
esac
case "$sid" in *[!0-9A-Fa-f-]*) exit 0 ;; esac
inbox="$state/inbox/$sid"
mkdir -p "$inbox" 2>/dev/null || exit 0
lock="$inbox/.waiter"
if ! mkdir "$lock" 2>/dev/null; then
	old=$(cat "$lock/pid" 2>/dev/null)
	if [ -n "$old" ] && kill -0 "$old" 2>/dev/null; then exit 0; fi
	rm -rf "$lock" 2>/dev/null
	mkdir "$lock" 2>/dev/null || exit 0
fi
echo $$ >"$lock/pid"
trap 'rm -rf "$lock"' EXIT
left="${NEO_WAIT_SECONDS:-3500}"
while [ "$left" -gt 0 ]; do
	for f in "$inbox"/*.msg; do
		[ -f "$f" ] || continue
		taken="$f.taken"
		mv "$f" "$taken" 2>/dev/null || continue
		# at most 10,000 characters are delivered (the hook output cap)
		head -c 10000 "$taken" >&2
		rm -f "$taken"
		exit 2
	done
	sleep 1
	left=$((left - 1))
done
exit 0
