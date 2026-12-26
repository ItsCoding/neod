#!/bin/sh
# neo-event: one compact JSON line of metadata per Claude Code hook event, delivered to neo.
#
# Contract (the plugin must never be able to hurt the session it watches):
#   - exits 0 whatever happens, prints nothing on stdout or stderr, reads only stdin;
#   - no TCP and no listening socket of its own: delivery is (1) one short connection to neo's unix socket
#     "$state/events.sock" when neo listens there (same OS user, 2 s alarm, 0.5 s for SessionEnd), which counts only when neo answers `ok` after it
#     took the line, else (2) the spool, a file in the session user's own state directory (mode 600/700), which neo reads over
#     the ssh it already uses for the terminal and truncates;
#   - metadata only, and every field a value of a fixed shape or left out: the event name and the ids of the session, agent, tool
#     call, prompt and task, the names of the tool, agent type, teammate and team, the permission mode, the working folder and the
#     paths of the transcripts (so neo can find them: one line, starting with a slash), the code words (lower case letters and
#     underscores, at most 40) of reason, source, trigger, notification type and error, numbers and lengths. Prompts, tool input
#     and output, Claude's text, error messages and the sentences some events carry as a reason are NOT copied: a value that
#     does not have its shape is dropped. neo reads content from the transcript, which is already on disk under the same user;
#   - bounded: stops writing the spool at 1 MiB (neo down) instead of filling the disk.
# This script sends no conversation. The plugin's mod does (hooks/memory/), and
# only for a project the owner answered Yes to on this computer, with neod's address and a token set in the plugin's settings:
# the folder and repository address, what was typed and answered, commands with their output and file changes, after the
# secrets it recognises are removed. Before an answer it tells neod only the folder's name, a random id of the folder and one
# of this installation. Without the two settings, or with another answer, no conversation leaves this computer through it.
# The state folder is fixed: no environment variable (a project's settings can set one, `HOME` included) moves it. It is the
# one under the home folder of the passwd entry of this user; `$HOME` is used only where the passwd lookup gives nothing. The
# perl uses only modules of Debian's `perl-base` (IO::Socket::UNIX and the builtin 4-argument select for the sub-second wait).
umask 077
{
	home=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)
	case $home in /*) ;; *) home=$HOME;; esac
	# a home that is missing, not a folder or not ours is never made and never replaced by `$HOME`: no events (the status says why)
	[ -d "$home" ] && [ -O "$home" ] || exit 0
	state="$home/.local/state/neo/claude"
	mkdir -p "$state" || exit 0
	spool="$state/events.jsonl"
	input=$(cat)
	now=$(date +%s)
	if command -v jq >/dev/null 2>&1; then
		line=$(printf '%s' "$input" | jq -c --arg pane "${TMUX_PANE:-}" --arg tmux "${TMUX:-}" --argjson at "$now" '
			# Every field is a value of a fixed shape or nothing: no free text can pass, whatever Claude Code puts in an event.
			# A shape must match the whole string (\A and \z, not the line anchors ^ and $), so a word followed by more lines fails.
			def shape(re): if type == "string" and test("\\A(" + re + ")\\z") then . else null end;
			def code: shape("[a-z_]{1,40}");
			def word: shape("[A-Za-z]{1,40}");
			def id: shape("[A-Za-z0-9_-]{1,64}");
			def name: shape("[A-Za-z0-9_.:-]{1,64}");
			def path: if type == "string" and length <= 4096 and test("\\A/[^\\x00-\\x1f]*\\z") then . else null end;
			def count: if type == "number" and . >= 0 and . < 1e9 then floor else null end;
			def len: if type == "array" or type == "object" or type == "string" then length else null end;
			{
				v: 1, at: $at,
				pane: ($pane | shape("%[0-9]{1,10}")),
				tmux: ($tmux | shape("[A-Za-z0-9_./-]{1,200},[0-9]{1,10},[0-9]{1,10}")),
				event: (.hook_event_name | word), session: (.session_id | shape("[0-9A-Fa-f-]{1,64}")),
				cwd: (.cwd | path), transcript: (.transcript_path | path), agentTranscript: (.agent_transcript_path | path),
				mode: (.permission_mode | word),
				source: (.source | code), reason: (.reason | code), trigger: (.trigger | code),
				notification: (.notification_type | code), error: (.error | code),
				agent: (.agent_id | id), agentType: (.agent_type | name),
				tool: (.tool_name | name), toolUse: (.tool_use_id | id), promptId: (.prompt_id | id),
				task: (.task_id | shape("[A-Za-z0-9_-]{1,32}")), teammate: (.teammate_name | id),
				team: (.team_name | shape("[A-Za-z0-9][A-Za-z0-9_-]{0,63}")),
				durationMs: (.duration_ms | count), stopActive: (.stop_hook_active | if type == "boolean" then . else null end),
				background: (.background_tasks | len), crons: (.session_crons | len),
				promptChars: (.prompt | len), lastMessageChars: (.last_assistant_message | len)
			} | select(.event != null and .session != null) | with_entries(select(.value != null and .value != ""))')
	else
		# No jq: the identifying head from the first 2 KiB (session_id and hook_event_name come first), then the few plain
		# words neo's state machine reads (the first match of each in the whole event, charset-bound: only a word of that shape gets
		# into the line, never a sentence; a key of the same name inside a tool's input can supply such a word).
		head=$(printf '%s' "$input" | head -c 2048)
		ev=$(printf '%s' "$head" | sed -n 's/.*"hook_event_name" *: *"\([A-Za-z]*\)".*/\1/p' | head -n 1)
		sid=$(printf '%s' "$head" | sed -n 's/.*"session_id" *: *"\([0-9A-Fa-f-]*\)".*/\1/p' | head -n 1)
		line=
		if [ -n "$ev" ] && [ -n "$sid" ]; then
			pane=$(printf '%s' "${TMUX_PANE:-}" | grep -E '^%[0-9]{1,10}$' | head -n 1)
			tmx=$(printf '%s' "${TMUX:-}" | grep -E '^[A-Za-z0-9_./-]{1,200},[0-9]{1,10},[0-9]{1,10}$' | head -n 1)
			extra=
			for pair in reason:reason:'[a-z_]{1,40}' source:source:'[a-z_]{1,40}' trigger:trigger:'[a-z_]{1,40}' notification_type:notification:'[a-z_]{1,40}' error:error:'[a-z_]{1,40}' agent_id:agent:'[A-Za-z0-9_-]{1,64}' teammate_name:teammate:'[A-Za-z0-9_-]{1,64}' team_name:team:'[A-Za-z0-9][A-Za-z0-9_-]{0,63}' task_id:task:'[A-Za-z0-9_-]{1,32}' tool_name:tool:'[A-Za-z0-9_.:-]{1,64}'; do
				key=${pair%%:*}; rest=${pair#*:}; out=${rest%%:*}; cls=${rest#*:}
				val=$(printf '%s' "$input" | head -c 1048576 | grep -oE "\"$key\" *: *\"$cls\"" | head -n 1 | sed 's/.*: *"\(.*\)"$/\1/')
				[ -n "$val" ] && extra="$extra,\"$out\":\"$val\""
			done
			line=$(printf '{"v":1,"at":%s,"pane":"%s","tmux":"%s","event":"%s","session":"%s"%s,"degraded":true}' "$now" "$pane" "$tmx" "$ev" "$sid" "$extra")
		fi
	fi
	[ -n "$line" ] || exit 0
	# Socket first (one short local connection, 2 s alarm, `ok` expected back); the spool file when neo is not listening, too
	# slow, or did not take the line.
	# SessionEnd runs synchronously under a 1 s timeout of Claude Code (hooks.json): its wait for the answer is shorter than that.
	case $line in *'"event":"SessionEnd"'*) ackwait=0.5;; *) ackwait=2;; esac
	sock="$state/events.sock"
	if [ -S "$sock" ] && command -v perl >/dev/null 2>&1 && printf '%s\n' "$line" | perl -e '
		use IO::Socket::UNIX;
		$SIG{PIPE} = "IGNORE"; $SIG{ALRM} = sub { exit 1 }; alarm 2;
		my $wait = $ARGV[1];
		my $s = IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $ARGV[0], Timeout => $wait < 1 ? $wait / 2 : 1) or exit 1;
		my $l = <STDIN>; print $s $l or exit 1; $s->flush;
		my ($in, $r) = ("", "");
		vec($in, fileno($s), 1) = 1;
		for (1 .. 4) {
			my ($n, $left) = select(my $out = $in, undef, undef, $wait);
			exit 1 unless $n > 0;
			$wait = $left;
			last unless sysread($s, $r, 16, length $r);
			last if $r =~ /\n/;
		}
		exit 1 unless $r eq "ok\n";
		close($s) or exit 1;
	' "$sock" "$ackwait"; then
		:
	else
		size=$(wc -c <"$spool" 2>/dev/null || echo 0)
		[ "${size:-0}" -gt 1048576 ] && exit 0
		printf '%s\n' "$line" >>"$spool"
	fi
} >/dev/null 2>&1
exit 0
