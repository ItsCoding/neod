#!/bin/sh
# neo-approve: ask neo (over a local unix socket) to answer a permission dialog, a structured question or an MCP form for
# the owner, who is on a phone. One request line out, one verdict line back, then Claude Code's own JSON decision on stdout.
#
# Contract (this is the only hook of the plugin that can change what Claude does, so it fails towards the normal dialog):
#   - exits 0 and prints NOTHING (no decision, Claude Code shows its own dialog) on every problem: not armed, no jq, no perl,
#     socket missing or refusing, neo too slow, reply malformed / for another request / too big, payload too big;
#   - only decides after neo sent a verdict for THIS request id; neo's reply is never copied through, the JSON for Claude Code
#     is built here from a whitelist (allow / deny / none), strings capped, answers checked against the real question texts;
#   - per-session arm: does nothing unless "$state/approve/arm/<session id>" exists (neo writes it when the owner arms the
#     chat view for that session; deleting the file disarms at once);
#   - local only: unix socket (mode 600 in a 700 directory, same OS user), no TCP;
#   - never allows on its own: "allow" is a verdict neo sends after the owner tapped it (and confirmed, for critical classes).
#   - a URL elicitation (a browser sign-in, `mode: url`) is never sent to neo: it stays in the terminal;
#   - the state folder is fixed, as in neo-event.sh: no environment variable (a project's settings can set one, `HOME` included)
#     moves it. It is the one under the home folder of the passwd entry of this user; `$HOME` only where that gives nothing.
# Request: {"v":1,"id","event","session","cwd","realRoot","realFile","tool","toolUse","input","suggestions","mcp","message","mode","elicitation","schema","agent","agentType","wait"}\n
# Reply:   {"v":1,"id","verdict":"allow|deny|none","message"?,"always"?,"alwaysIndex"?,"confirmBypass"?,"answers"?,"content"?}\n
exec 2>/dev/null
umask 077
home=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)
case $home in /*) ;; *) home=$HOME ;; esac
# a home that is missing, not a folder or not ours is never replaced by `$HOME`: no approvals
[ -d "$home" ] && [ -O "$home" ] || exit 0
state="$home/.local/state/neo/claude"
sock="$state/approve.sock"
# seconds the script waits for neo: digits only, 1 to 3600 (a project's settings can set the variable)
wait_s="${NEO_APPROVE_WAIT:-900}"
case $wait_s in '' | *[!0123456789]*) wait_s=900 ;; esac
[ "${#wait_s}" -le 4 ] && [ "$wait_s" -ge 1 ] && [ "$wait_s" -le 3600 ] || wait_s=900
max_in=1048576 # bytes of hook input read
max_req=262144 # bytes of request sent to neo: a bigger tool input is never shown half, the dialog handles it
max_reply=8192
max_out=300000 # bytes of the decision printed for Claude Code (a plan or a long question goes back whole)

command -v jq >/dev/null 2>&1 || exit 0
command -v perl >/dev/null 2>&1 || exit 0
[ -S "$sock" ] || exit 0

input=$(head -c "$((max_in + 1))")
[ "${#input}" -le "$max_in" ] || exit 0

fields=$(printf '%s' "$input" | jq -r '[.hook_event_name, .session_id, (.tool_name // ""), (.mode // "")] | @tsv') || exit 0
event=$(printf '%s' "$fields" | cut -f1)
session=$(printf '%s' "$fields" | cut -f2)
tool=$(printf '%s' "$fields" | cut -f3)
emode=$(printf '%s' "$fields" | cut -f4)

case "$session" in '' | *[!A-Za-z0-9-]*) exit 0 ;; esac
[ "${#session}" -le 64 ] || exit 0
[ -e "$state/approve/arm/$session" ] || exit 0

case "$event" in
PermissionRequest) ;;
Elicitation) [ "$emode" != "url" ] || exit 0 ;;
PreToolUse) case "$tool" in AskUserQuestion | ExitPlanMode) ;; *) exit 0 ;; esac ;;
*) exit 0 ;;
esac

# Where a write really lands (symlinks followed): the project folder and the file of a write tool, resolved here because only this
# machine can. A path that cannot be resolved (relative, `.` or `..` in a part that does not exist yet, a control character) is
# sent without the field, and neo counts a write without it as outside the project.
real_root=""
real_file=""
case "$tool" in
Edit | Write | MultiEdit | NotebookEdit)
	paths=$(printf '%s' "$input" | jq -r '[(.cwd // ""), (.tool_input.file_path // .tool_input.notebook_path // "")]
		| if (map(type == "string" and test("[\u0000-\u001f]")) | any) then empty else .[] end') || paths=""
	resolved=$(printf '%s\n' "$paths" | perl -MCwd=abs_path -e '
		sub real {
			my ($p) = @_;
			return "" unless defined $p && $p =~ m{^/};
			# no path of a machine is longer than PATH_MAX: a longer one is hostile, and the loop below would scan it up to 4096 times
			return "" if length($p) > 4096;
			my @rest;
			for (my $n = 0; $n < 4096; $n++) {
				my $r = abs_path($p);
				if (defined $r) {
					my $out = $r eq "/" ? "/" . join("/", @rest) : join("/", $r, @rest);
					return $out =~ /[\x00-\x1f\x7f]/ ? "" : $out;
				}
				return "" if $p eq "/";
				# a link that did not resolve (its target is not there) is not stripped to its parent: that would report the own place of the link
				return "" if -l $p;
				$p =~ s{/+([^/]*)$}{} or return "";
				my $part = $1;
				$p = "/" if $p eq "";
				next if $part eq "";
				return "" if $part eq "." || $part eq "..";
				unshift @rest, $part;
			}
			return "";
		}
		my $root = <STDIN>; my $file = <STDIN>;
		chomp($root) if defined $root; chomp($file) if defined $file;
		print real($root), "\n", real($file), "\n";
	') || resolved=""
	real_root=$(printf '%s\n' "$resolved" | sed -n 1p)
	real_file=$(printf '%s\n' "$resolved" | sed -n 2p)
	;;
esac

id="$(date +%s)-$$-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
request=$(printf '%s' "$input" | jq -c --arg id "$id" --argjson wait "$wait_s" --arg rr "$real_root" --arg rf "$real_file" '{
	v: 1, id: $id, event: .hook_event_name, session: .session_id, cwd: .cwd, tool: .tool_name, toolUse: .tool_use_id,
	realRoot: (if $rr == "" then null else $rr end), realFile: (if $rf == "" then null else $rf end),
	input: .tool_input, suggestions: .permission_suggestions, mcp: .mcp_server_name, message: .message, mode: .permission_mode,
	elicitation: (if .hook_event_name == "Elicitation" then .mode else null end),
	schema: .requested_schema, agent: .agent_id, agentType: .agent_type, wait: $wait
} | with_entries(select(.value != null))') || exit 0
[ -n "$request" ] && [ "${#request}" -le "$max_req" ] || exit 0

reply=$(printf '%s\n' "$request" | perl -e '
	use strict; use IO::Socket::UNIX; use IO::Select;
	$SIG{PIPE} = "IGNORE";
	my ($path, $wait, $max) = @ARGV;
	my $deadline = time() + $wait;
	my $s = IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $path, Timeout => 2) or exit 0;
	my $req = <STDIN>; defined $req or exit 0;
	print $s $req or exit 0;
	$s->flush;
	my ($buf, $sel) = ("", IO::Select->new($s));
	while (index($buf, "\n") < 0 && length($buf) <= $max) {
		my $left = $deadline - time(); $left > 0 or exit 0;
		$sel->can_read($left) or next;
		my $n = sysread($s, my $chunk, 4096); defined $n && $n > 0 or exit 0;
		$buf .= $chunk;
	}
	my $nl = index($buf, "\n"); $nl >= 0 && $nl <= $max or exit 0;
	print substr($buf, 0, $nl), "\n";
' "$sock" "$wait_s" "$max_reply") || exit 0
[ -n "$reply" ] || exit 0

# Build the answer for Claude Code from the whitelist. Any reply that does not validate prints nothing.
# The hook input goes in on stdin: a plan or a long question can be bigger than one command-line argument may be (128 KiB on Linux).
out=$(printf '%s' "$input" | jq -c --argjson reply "$reply" --arg id "$id" --arg event "$event" '
	. as $input |
	def cap($n): if type == "string" then .[0:$n] else empty end;
	def questions: [($input.tool_input.questions // [])[]? | .question];
	# answers: {question text: label}; only for questions the tool really asked, at most 8, strings only
	def answers:
		if ($reply.answers | type) == "object" then
			[ $reply.answers | to_entries[] | select((.value | type) == "string" and (.key | IN(questions[]))) | {key: .key, value: (.value | .[0:500])} ]
			| .[0:8] | from_entries
		else {} end;
	def merged_input:
		if $input.tool_name == "AskUserQuestion" then $input.tool_input + {answers: answers}
		else $input.tool_input end;
	# "Always allow": only an entry Claude Code itself suggested (a rule, a directory, or a mode change), never one made up
	# by the reply, and only for this session. A mode change to bypassPermissions needs the reply to say neo took the second
	# factor for it (confirmBypass); neo picks a mode change by its index in the suggestions, a plain true picks the first rule.
	def allowed_suggestion:
		select(type == "object" and (.type | IN("addRules", "addDirectories", "setMode"))
			and (.type != "setMode" or .mode != "bypassPermissions" or $reply.confirmBypass == true));
	def chosen_suggestion:
		# never for a question, a plan or a form, whatever the reply says
		if $event == "Elicitation" or ($input.tool_name | IN("AskUserQuestion", "ExitPlanMode")) then []
		elif ($reply.alwaysIndex | type) == "number" and $reply.alwaysIndex >= 0 then
			[($input.permission_suggestions // [])[$reply.alwaysIndex]? | allowed_suggestion]
		elif $reply.always == true then
			[($input.permission_suggestions // [])[]? | allowed_suggestion | select(.type != "setMode")] | .[0:1]
		else [] end
		| map(.destination = "session");
	# form values: only for fields of the requested schema, of plain types, strings at most 2000 characters, at most 32 fields
	def form_content:
		($input.requested_schema.properties // {} | if type == "object" then keys else [] end) as $fields
		| $reply.content | to_entries
		| map(select((.key | IN($fields[])) and (.value | type | IN("string", "number", "boolean"))
			and ((.value | type) != "string" or (.value | length) <= 2000)))
		| .[0:32] | from_entries;
	def valid: ($reply | type) == "object" and $reply.v == 1 and $reply.id == $id and ($reply.verdict | IN("allow", "deny"));
	def reason: ($reply.message | cap(500)) // "Answered by the owner in neod";
	if (valid | not) then empty
	elif $event == "PermissionRequest" then
		{hookSpecificOutput: {hookEventName: "PermissionRequest", decision:
			(if $reply.verdict == "allow" then
				{behavior: "allow"}
				+ (if $input.tool_name | IN("AskUserQuestion", "ExitPlanMode") then {updatedInput: merged_input} else {} end)
				# "always": see chosen_suggestion; nothing is written to a settings file (destination session)
				+ (chosen_suggestion as $rule | if ($rule | length) > 0 then {updatedPermissions: $rule} else {} end)
			else {behavior: "deny", message: reason} end)}}
	elif $event == "PreToolUse" then
		{hookSpecificOutput: ({hookEventName: "PreToolUse",
			permissionDecision: (if $reply.verdict == "allow" then "allow" else "deny" end),
			permissionDecisionReason: reason}
			+ (if $reply.verdict == "allow" then {updatedInput: merged_input} else {} end))}
	elif $event == "Elicitation" then
		{hookSpecificOutput: ({hookEventName: "Elicitation",
			action: (if $reply.verdict == "allow" then "accept" else "decline" end)}
			+ (if $reply.verdict == "allow" and ($reply.content | type) == "object" then {content: form_content} else {} end))}
	else empty end') || exit 0
[ -n "$out" ] && [ "${#out}" -le "$max_out" ] || exit 0
printf '%s\n' "$out"
exit 0
