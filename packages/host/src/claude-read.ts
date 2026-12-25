import { CLAUDE_AGENT_ID, NeoError } from "@neo/shared";

// Reading a byte range of a Claude Code transcript on a machine of a terminal target, over the terminal's own ssh. Not
// `runScript`: that keeps 256 KiB of text and decodes UTF-8, which breaks byte offsets and lines past 256 KiB. The remote
// side is one fixed program; the only values that reach it are a home-relative path that must match CLAUDE_TRANSCRIPT_PATH
// and two decimal integers, all checked here before any ssh starts.

/** `<project folder>/<session uuid>.jsonl` under the login user's home; nothing else can be read through the driver. */
export const CLAUDE_TRANSCRIPT_PATH =
	/^\.claude\/projects\/[A-Za-z0-9-]{1,255}\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.jsonl$/;

/** `<project folder>/<session uuid>/subagents/agent-<id>.jsonl`: the transcript of one subagent of a session (the id as CLAUDE_AGENT_ID). */
export const CLAUDE_SUBAGENT_PATH = new RegExp(
	`^\\.claude/projects/[A-Za-z0-9-]{1,255}/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/subagents/agent-${CLAUDE_AGENT_ID.source.slice(1, -1)}\\.jsonl$`,
);

/**
 * `<project folder>/<session uuid>/tool-results/<name>`: an output Claude Code saved to a file instead of returning it. The name
 * starts with a letter or digit (no dot file, no `..`) and holds letters, digits, dot, underscore and hyphen only.
 */
export const CLAUDE_TOOL_RESULT_PATH =
	/^\.claude\/projects\/[A-Za-z0-9-]{1,255}\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/tool-results\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Every path the reader serves: a session transcript, a subagent transcript or a saved tool output of a session. */
export function isClaudeReadPath(path: string): boolean {
	return (
		CLAUDE_TRANSCRIPT_PATH.test(path) ||
		CLAUDE_SUBAGENT_PATH.test(path) ||
		CLAUDE_TOOL_RESULT_PATH.test(path)
	);
}

/** The most bytes one read returns. */
export const CLAUDE_READ_MAX_BYTES = 4 * 1024 * 1024;
export const CLAUDE_READ_TIMEOUT_MS = 15_000;

/**
 * `$1` path below `$HOME`, `$2` first byte, `$3` most bytes, `$4` `end` (read the last `$3` bytes) or `from`. Prints
 * `<inode> <size> <start>` and a newline, then the bytes. Exit 3: no such file (a symlink counts as none, as a symlinked folder
 * of the path does: it could point anywhere); 4: the file cannot be stat'ed.
 *
 * The file is opened once and every later look and the read itself go through that descriptor, and the path is checked after the
 * open: no component below the home is a symlink and the path still names the very file that is open (same inode). A process of the
 * same user that swaps a link in right between the open and the check, and back right after it, is not stopped: this is a hardening
 * of the common case, not a boundary (the same user can read the file anyway).
 */
export const CLAUDE_READ_SCRIPT = `f="$HOME/$1"
[ -f "$f" ] || exit 3
exec 3< "$f"
d=$HOME; o=$IFS; IFS=/
for c in $1; do d="$d/$c"; [ -L "$d" ] && exit 3; done
IFS=$o
a=$(stat -c '%i' -- "$f" 2>/dev/null || stat -f '%i' -- "$f" 2>/dev/null) || exit 4
s=$(stat -L -c '%i %s' -- /dev/fd/3 2>/dev/null || stat -L -f '%i %z' -- /dev/fd/3 2>/dev/null) || exit 4
[ "$a" = "\${s%% *}" ] || exit 3
set -- "$1" "$2" "$3" "$4" $s
if [ "$4" = end ]; then st=$(( $6 > $3 ? $6 - $3 : 0 )); else st=$2; fi
printf '%s %s %s\\n' "$5" "$6" "$st"
tail -c +"$(( st + 1 ))" <&3 | head -c "$3"
`;

export interface ClaudeReadOptions {
	/** The terminal target; the host when missing. */
	target?: string;
	/** Relative to the login user's home; must match CLAUDE_TRANSCRIPT_PATH or CLAUDE_SUBAGENT_PATH. */
	path: string;
	/** The first byte to read (ignored with `fromEnd`). */
	from: number;
	/** At most this many bytes, 1 to CLAUDE_READ_MAX_BYTES. */
	maxBytes: number;
	/** Read the last `maxBytes` bytes (`start = max(0, size - maxBytes)`). */
	fromEnd?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Lets a saved ssh server (`srv-...`) be the target; without it one is refused. */ savedServer?: true;
}

export interface ClaudeReadResult {
	/** The inode, as a decimal string (it may not fit a number). */
	ino: string;
	/** The size of the file when it was read. */
	size: number;
	/** The offset of the first byte of `bytes`. */
	start: number;
	bytes: Buffer;
}

const isCount = (value: number): boolean =>
	Number.isSafeInteger(value) && value >= 0;

/** Throws `NeoError("INVALID")` for anything the remote program must never see. */
export function checkClaudeRead(options: ClaudeReadOptions): void {
	if (!isClaudeReadPath(options.path))
		throw new NeoError("INVALID", "Not a Claude Code transcript path");
	if (!options.fromEnd && !isCount(options.from))
		throw new NeoError("INVALID", "The read offset must be a whole number");
	if (
		!Number.isSafeInteger(options.maxBytes) ||
		options.maxBytes < 1 ||
		options.maxBytes > CLAUDE_READ_MAX_BYTES
	)
		throw new NeoError("INVALID", "The read size is out of range");
}

/** The words after `neo-script`. */
export function claudeReadArgs(options: ClaudeReadOptions): string[] {
	return [
		options.path,
		String(options.fromEnd ? 0 : options.from),
		String(options.maxBytes),
		options.fromEnd ? "end" : "from",
	];
}

/** The script's answer: null for a missing file; an error for anything else that is not a header and bytes. */
export function parseClaudeRead(
	code: number,
	stdout: Buffer,
): ClaudeReadResult | null {
	if (code === 3) return null;
	if (code !== 0) throw new Error("The transcript could not be read");
	const newline = stdout.indexOf(0x0a);
	const header = /^(\d+) (\d+) (\d+)$/.exec(
		newline < 0 ? "" : stdout.subarray(0, newline).toString("latin1"),
	);
	if (!header) throw new Error("unreadable transcript header");
	return {
		ino: header[1] as string,
		size: Number(header[2]),
		start: Number(header[3]),
		bytes: stdout.subarray(newline + 1),
	};
}
