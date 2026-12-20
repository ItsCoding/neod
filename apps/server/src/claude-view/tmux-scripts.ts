import { type LiveSession, parseLiveSession } from "./locate.js";

// The fixed programs that look at a neo terminal session's tmux pane and press keys in it, run with `runScript` over the
// terminal's ssh (or as a plain sh on the host). Each is a constant: the only values that reach it are validated arguments
// (the terminal session id, the Claude pid, a buffer name, a mode word, a checksum). Message text is never an argument: the paste
// program reads it from standard input. Every program checks its arguments again before it runs tmux, and the ones that press a
// key make their last veto in the same process as the key, because a dialog can open between the look and the key.
//
// Every program works on the PANE the probe found Claude in (`%<n>` on the tmux server with a known pid), never on the session's
// active pane: a teammate's pane or a plain shell can be the active one while the lead's Claude works elsewhere. The first four
// arguments are the same in all of them: `$1` terminal session id, `$2` Claude pid, `$3` pane id, `$4` tmux server pid. A
// program refuses with exit 3 unless that pane is still there, belongs to the session `neo-<id>`, runs on that tmux server and
// its process is the Claude or an ancestor of it. The check runs in the same process as the keys, and again right before each
// key or paste. `-u` keeps tmux in UTF-8 mode over ssh, where the locale may be empty.

export const BUFFER_NAME = /^neo-cv-[a-z0-9]{12}$/;
export const CHECKSUM = /^\d{1,10} \d{1,10}$/;
/** A tmux pane id, as the probe prints it. */
export const PANE_ID = /^%\d{1,6}$/;

/** Where the keys go: the Claude process and the pane it runs in, on the tmux server the probe saw. */
export interface PaneRef {
	paneId: string;
	/** The pid of that pane's tmux server: pane ids restart at `%0` with every tmux server. */
	serverPid: number;
}

/** The four arguments every program starts with. */
export function paneArgs(
	terminalId: string,
	pid: number,
	pane: PaneRef,
): string[] {
	return [terminalId, String(pid), pane.paneId, String(pane.serverPid)];
}

/** The exit codes the programs use; anything else is a failure of ssh or sh itself. */
export const EXIT = {
	BAD_ARGS: 2,
	NO_PANE: 3,
	TMUX_FAILED: 4,
	VETO: 5,
	CHANGED: 6,
	/** ENTER: Claude is working, and the caller did not ask to type into a working session. */
	BUSY: 7,
	/** Claude is stopped (Ctrl-Z) or in the background: it runs below the pane, but the shell has the terminal. `fg` brings it back. */
	STOPPED: 8,
} as const;

// the letters are spelled out: a range like a-z also matches capitals in some locales; the length is a pattern of ten `?`
const ID_CHECK = `case $1 in ''|*[!abcdefghijklmnopqrstuvwxyz0123456789]*) exit 2;; esac
case $1 in ??????????) ;; *) exit 2;; esac
`;
const PID_CHECK = `case $2 in ''|*[!0123456789]*) exit 2;; esac
case $2 in ???????????*) exit 2;; esac
`;
// The pane the program may touch: `$3` is `%` and at most six digits, `$4` the tmux server pid. `pane_ok` exits 3 unless that
// pane is in the session `neo-<id>` of the server with that pid, and its process is the Claude (`$2`) or one of the Claude's
// ancestors (walked up with ps, at most 64 steps); it exits 8 (STOPPED) when Claude is stopped or not in the foreground process group of the pane's terminal. It reads the values from variables, not from `$1`: inside a function those are
// the function's own arguments.
const PANE_CHECK = `case $3 in %*) ;; *) exit 2;; esac
pn=\${3#%}
case $pn in ''|*[!0123456789]*) exit 2;; esac
case $pn in ???????*) exit 2;; esac
case $4 in ''|*[!0123456789]*) exit 2;; esac
case $4 in ???????????*) exit 2;; esac
id=$1; cp=$2; t=$3; srv=$4; b=
bail() { [ -z "$b" ] || tmux -u -L neo delete-buffer -b "$b" 2>/dev/null; exit "$1"; }
pane_ok() {
	i=$(tmux -u -L neo display-message -p -t "$t" '#{pid} #{session_name} #{pane_pid}' 2>/dev/null) || bail 3
	sp=\${i%% *}; i=\${i#* }; sn=\${i%% *}; pp=\${i#* }
	[ "$sp" = "$srv" ] && [ "$sn" = "neo-$id" ] || bail 3
	case $pp in ''|*[!0123456789]*) bail 3;; esac
	q=$cp; k=0
	until [ "$q" = "$pp" ]; do
		k=$((k + 1)); [ "$k" -le 64 ] || bail 3
		q=$(ps -o ppid= -p "$q" 2>/dev/null | tr -d ' ')
		case $q in ''|*[!0123456789]*|0) bail 3;; esac
	done
	# Claude below the pane is not enough: stopped (Ctrl-Z) or put in the background, the shell has the terminal and a paste or key would
	# land there. Claude must be running and its process group must be the terminal's foreground group.
	s=$(ps -o stat= -o pgid= -o tpgid= -p "$cp" 2>/dev/null) || bail 3
	set -- $s
	case $1 in '') bail 3;; *[Tt]*) bail 8;; esac
	case $2 in ''|*[!0123456789]*) bail 3;; esac
	[ "$2" = "$3" ] || bail 8
}
`;
const COMMON = ID_CHECK + PID_CHECK + PANE_CHECK;

/** `$1` terminal session id, `$2` Claude pid, `$3` pane id, `$4` tmux server pid. Prints `mode <in_mode> <pane_pid>`, `alive`, `reg`, `vim` (the login user's editor mode is vim, or unknown: fail closed), `screen`, the visible screen. */
export const LOOK_SCRIPT =
	COMMON +
	String.raw`pane_ok
m=$(tmux -u -L neo display-message -p -t "$t" '#{pane_in_mode} #{pane_pid}' 2>/dev/null) || exit 3
printf 'mode %s\n' "$m"
if kill -0 "$2" 2>/dev/null; then echo 'alive 1'; else echo 'alive 0'; fi
f="$HOME/.claude/sessions/$2.json"
printf 'reg '; if [ -f "$f" ]; then head -c 8192 -- "$f" | tr '\n\r\t' '   '; fi; printf '\n'
c="$HOME/.claude.json"
# the whole file is read (the key may sit after a huge projects map); a file that cannot be read or is too big to be sure of counts as vim
if [ ! -e "$c" ]; then echo 'vim 0'
elif [ "$(wc -c <"$c" 2>/dev/null || echo 999999999)" -gt 33554432 ]; then echo 'vim 1'
else grep -q '"editorMode" *: *"vim"' "$c" 2>/dev/null; case $? in 1) echo 'vim 0';; *) echo 'vim 1';; esac
fi
echo screen
tmux -u -L neo capture-pane -p -e -t "$t" 2>/dev/null | head -c 65536
`;

/** `$1` to `$4` as everywhere, `$5` buffer name `neo-cv-<12 chars>`, `$6` `cr` | `lf`. The text is on standard input. */
export const PASTE_SCRIPT =
	COMMON +
	`case $5 in neo-cv-????????????) ;; *) exit 2;; esac
case $5 in neo-cv-*[!abcdefghijklmnopqrstuvwxyz0123456789]*) exit 2;; esac
case $6 in cr) r=;; lf) r=-r;; *) exit 2;; esac
pane_ok
tmux -u -L neo load-buffer -b "$5" - || exit 4
b=$5
pane_ok
tmux -u -L neo paste-buffer -p -d $r -b "$b" -t "$t" || { tmux -u -L neo delete-buffer -b "$b" 2>/dev/null; exit 4; }
`;

/**
 * `$1` to `$4` as everywhere, `$5` `idle` | `any`. Presses Enter unless the registry says waiting, tmux is in a mode
 * or a dialog footer shows; with `idle` also not while Claude works (registry `busy` or "esc to interrupt" on the screen): a turn
 * that started after the guard's look must not get the Enter (exit 7).
 */
export const ENTER_SCRIPT =
	COMMON +
	`case $5 in idle|any) ;; *) exit 2;; esac
pane_ok
mode=$5; f="$HOME/.claude/sessions/$cp.json"
if [ -f "$f" ] && head -c 8192 -- "$f" | grep -q '"status" *: *"waiting"'; then exit 5; fi
[ "$(tmux -u -L neo display-message -p -t "$t" '#{pane_in_mode}' 2>/dev/null)" = 0 ] || exit 5
s=$(tmux -u -L neo capture-pane -p -t "$t" 2>/dev/null | awk 'NF{n=NR} {l[NR]=$0} END{for(i=n-13;i<=n;i++) if(i>0) print l[i]}')
if printf '%s\n' "$s" | grep -Eqi 'esc to cancel|enter to confirm'; then exit 5; fi
if [ "$mode" = idle ]; then
	if [ -f "$f" ] && head -c 8192 -- "$f" | grep -q '"status" *: *"busy"'; then exit 7; fi
	if printf '%s\n' "$s" | grep -Eqi 'esc to interrupt'; then exit 7; fi
fi
pane_ok
tmux -u -L neo send-keys -t "$t" Enter || exit 4
`;

/** `$1` to `$4` as everywhere, `$5` `slash` | `stop` | `close`, `$6` the peeked checksum (close only). */
export const KEY_SCRIPT =
	COMMON +
	String.raw`case $5 in slash|stop|close) ;; *) exit 2;; esac
case $5 in close) case $6 in ''|*[!0123456789\ ]*) exit 2;; esac;; esac
pane_ok
f="$HOME/.claude/sessions/$cp.json"
reg() { [ -f "$f" ] && head -c 8192 -- "$f" | grep -q "\"status\" *: *\"$1\""; }
case $5 in
slash) reg waiting && exit 5
	[ "$(tmux -u -L neo display-message -p -t "$t" '#{pane_in_mode}' 2>/dev/null)" = 0 ] || exit 5
	pane_ok
	tmux -u -L neo send-keys -t "$t" -l / || exit 4;;
stop) reg busy || exit 5; reg waiting && exit 5
	[ "$(tmux -u -L neo display-message -p -t "$t" '#{pane_in_mode}' 2>/dev/null)" = 0 ] || exit 5
	pane_ok
	tmux -u -L neo send-keys -t "$t" Escape || exit 4;;
close)
	# only a panel of Claude Code's own ("dialog open"): a permission prompt or a question is answered, never closed, from here
	reg waiting || exit 5
	head -c 8192 -- "$f" | grep -q '"waitingFor" *: *"dialog open"' || exit 5
	s=$(tmux -u -L neo capture-pane -p -t "$t" 2>/dev/null) || exit 3
	[ "$(printf '%s\n' "$s" | cksum)" = "$6" ] || exit 6
	pane_ok
	tmux -u -L neo send-keys -t "$t" Escape || exit 4;;
*) exit 2;;
esac
`;

/** `$1` to `$4` as everywhere. Prints `sum <cksum>` and the plain visible screen after `screen`. */
export const CAPTURE_SCRIPT =
	COMMON +
	String.raw`pane_ok
s=$(tmux -u -L neo capture-pane -p -t "$t" 2>/dev/null) || exit 3
printf 'sum %s\n' "$(printf '%s\n' "$s" | cksum)"
echo screen
printf '%s\n' "$s" | head -c 131072
`;

/** `$1` is the Claude session id. Adds it to the machine's record of sessions that were reloaded (at most 256 lines). */
export const RECORD_SCRIPT = String.raw`sid=$1
case $sid in ????????-????-????-????-????????????) ;; *) exit 2;; esac
case $sid in *[!0123456789abcdefABCDEF-]*) exit 2;; esac
s="$HOME/.local/state/neo/claude"; mkdir -p -- "$s" && chmod 700 -- "$s"
{ tail -n 255 "$s/reloaded" 2>/dev/null; printf '%s\n' "$sid"; } >"$s/reloaded.new" && mv -f -- "$s/reloaded.new" "$s/reloaded"
echo neo-cv:recorded
`;

export interface PaneLook {
	paneInMode: boolean;
	panePid: number | null;
	alive: boolean;
	registry: LiveSession | null;
	/** The login user's editor mode is vim: the prompt's normal mode shows no marker, its insert mode shows `-- INSERT --`. */
	vim: boolean;
	screen: string;
}

/** The LOOK program's answer. The screen is everything after the `screen` line; anything unreadable is the safe value. */
export function parseLook(stdout: string): PaneLook {
	const look: PaneLook = {
		paneInMode: false,
		panePid: null,
		alive: false,
		registry: null,
		vim: false,
		screen: "",
	};
	let sawMode = false;
	const lines = stdout.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		if (line === "screen") {
			look.screen = lines.slice(i + 1).join("\n");
			break;
		}
		if (line.startsWith("mode ")) {
			const [mode = "", pid = ""] = line.slice(5).trim().split(/\s+/);
			// an unknown mode value is copy mode: the guard refuses, it never types
			look.paneInMode = mode !== "0";
			look.panePid =
				/^\d{1,10}$/.test(pid) && Number(pid) > 0 ? Number(pid) : null;
			sawMode = true;
		} else if (line === "alive 1") look.alive = true;
		else if (line === "vim 1") look.vim = true;
		else if (line.startsWith("reg ")) {
			try {
				look.registry = parseLiveSession(JSON.parse(line.slice(4)));
			} catch {
				look.registry = null;
			}
		}
	}
	if (!sawMode) look.paneInMode = true;
	return look;
}

export interface PaneCapture {
	sum: string;
	screen: string;
}

/** The CAPTURE program's answer; null when the sum is not CHECKSUM-shaped. */
export function parseCapture(stdout: string): PaneCapture | null {
	const lines = stdout.split("\n");
	const first = lines[0] ?? "";
	if (!first.startsWith("sum ")) return null;
	const sum = first.slice(4).trim();
	if (!CHECKSUM.test(sum)) return null;
	if (lines[1] !== "screen") return null;
	return { sum, screen: lines.slice(2).join("\n") };
}
