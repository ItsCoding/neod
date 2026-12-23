import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { NeoError, type NeoErrorCode } from "@neo/shared";

/**
 * The program that stores a pasted file on the machine a terminal session runs on. It runs there as the session's login
 * user (`sh -c <script> neo-paste <mode> <name> <size>`, over the same ssh that carries the session; for a mock session
 * locally), reads the file from standard input and answers with one line: `OK <absolute path>` or `ERR <CODE> <text>`.
 *
 * - The folder is `~/.neo/uploads`, created 0700 (the user's own `.neo` folder, where neod keeps what it makes for the login
 *   user; before, it was `$XDG_CACHE_HOME/neo/paste` or `~/.cache/neo/paste`). Neither `~/.neo` nor the folder may be a
 *   symlink; the folder must be a real directory owned by the user; a loose mode is put right (the user owns it),
 *   anything else is refused. Nothing is written to an unchecked place.
 * - `name` must be `paste-` plus `[A-Za-z0-9._-]` only. The file is made as `<name>.part` with `set -C` (O_EXCL: never an
 *   existing file, never through a symlink), filled with exactly `size` bytes, checked, then hard-linked to `<name>`
 *   (which fails when `<name>` exists: nothing is ever overwritten) and the `.part` removed. A file that is not whole
 *   is removed, also on a signal or when the connection drops.
 * - Every `store` first deletes our own `paste-*` regular files older than 24 h from that folder and from the old one
 *   (`sweep` does only that); `find -type f -name 'paste-*' -user <me>` never matches a symlink, a directory or another
 *   user's file. The old folder is never made, and not entered when it is a symlink.
 * - `remove` deletes one `<name>` / `<name>.part` (after an upload broke off).
 *
 * POSIX sh with `find`, `head -c`, `ls`, `id`, `wc`, `tr`, `ln`: all there in Debian, Alpine (busybox) and macOS.
 */
// The script says first that it runs (`neod-in`): an upload that is stopped after that was signed in.
export const PASTE_SCRIPT = `
echo neod-in
mode=\${1:-}; name=\${2:-}; size=\${3:-}
fail() { printf 'ERR %s %s\\n' "$1" "$2"; exit 1; }
umask 077
me=$(id -u) || fail NOID "cannot tell who the user is"
case \${HOME:-} in /*) ;; *) fail NOHOME "the user has no home directory" ;; esac
case \${XDG_CACHE_HOME:-} in /*) cache=$XDG_CACHE_HOME ;; *) cache=$HOME/.cache ;; esac
neodir=$HOME/.neo
base=$neodir/uploads
old=$cache/neo/paste
if [ -L "$neodir" ]; then fail BADDIR "$neodir is not a plain directory"; fi
mkdir -p -- "$base" 2>/dev/null
if [ ! -d "$base" ] || [ -L "$base" ]; then fail BADDIR "$base is not a plain directory"; fi
set -f; set -- $(ls -ldn -- "$base"); set +f
perms=$1; owner=$3
[ "$owner" = "$me" ] || fail FOREIGN "$base belongs to another user"
case $perms in d???------*) ;; *) chmod -- 700 "$base" 2>/dev/null || fail BADMODE "cannot make $base private" ;; esac
valid() { case $1 in paste-*) case $1 in *[!A-Za-z0-9._-]*) return 1 ;; esac; [ \${#1} -le 80 ] ;; *) return 1 ;; esac; }
sweep() {
  find "$base" -maxdepth 1 -type f -name 'paste-*' -user "$me" -mmin +1440 -exec rm -f -- {} + 2>/dev/null
  # The folder of earlier versions (~/.cache/neo/paste): its paste files go the same way once they are a day old. The folder
  # itself and anything else in it are left alone, and a link in its place is not entered.
  if [ -d "$old" ] && [ ! -L "$old" ]; then
    find "$old" -maxdepth 1 -type f -name 'paste-*' -user "$me" -mmin +1440 -exec rm -f -- {} + 2>/dev/null
  fi
  return 0
}
case $mode in
sweep) sweep; printf 'OK %s\\n' "$base"; exit 0 ;;
remove)
  valid "$name" || fail NAME "not a paste file name"
  rm -f -- "$base/$name" "$base/$name.part"
  printf 'OK %s\\n' "$base"; exit 0 ;;
store) ;;
*) fail MODE "unknown mode" ;;
esac
valid "$name" || fail NAME "not a paste file name"
case $size in ""|*[!0-9]*) fail SIZE "bad size" ;; esac
[ \${#size} -le 12 ] || fail SIZE "bad size"
sweep
final=$base/$name; part=$final.part
if [ -e "$final" ] || [ -L "$final" ]; then fail EXISTS "$name exists"; fi
own=1
trap '[ -z "$own" ] || rm -f -- "$part"' EXIT
trap 'exit 1' HUP INT TERM
( set -C; : > "$part" ) 2>/dev/null || { own=; fail EXISTS "$name.part exists"; }
if [ "$size" != 0 ]; then head -c "$size" > "$part" || fail WRITE "cannot write $part"; fi
got=$(wc -c < "$part" | tr -d ' ')
[ "$got" = "$size" ] || fail INCOMPLETE "the file arrived incomplete"
ln -- "$part" "$final" 2>/dev/null || fail EXISTS "$name exists"
printf 'OK %s\\n' "$final"
`;

/** The words after `sh -c <script> neo-paste`. */
export const pasteArgs = (
	mode: "store" | "sweep" | "remove",
	name = "",
	size = 0,
): string[] => ["neo-paste", mode, name, String(size)];

export interface PasteStoreOptions {
	/** The terminal target the session runs on; the host when missing. */
	target?: string;
	/** `paste-<time>-<random>.<ext>`: made by the server, never from anything the client sent. */
	name: string;
	/** Exactly this many bytes are in `stream`. */
	size: number;
	stream: Readable;
	signal?: AbortSignal;
}

export interface PasteStored {
	/** Absolute path on the machine of the session. */
	path: string;
}

const ERR_CODE: Record<string, NeoErrorCode> = {
	NOID: "UNAVAILABLE",
	NOHOME: "FORBIDDEN",
	BADDIR: "FORBIDDEN",
	FOREIGN: "FORBIDDEN",
	BADMODE: "FORBIDDEN",
	EXISTS: "CONFLICT",
};

const MAX_OUTPUT = 64 * 1024;

/** The answer line of the script, or a `NeoError` for an `ERR` line / no answer. */
export function parsePasteAnswer(
	stdout: string,
	stderr = "",
	/** What of the machine's own words a message may hold. */
	told: (words: string) => string = (words) => words,
): PasteStored {
	for (const line of stdout.split("\n")) {
		const ok = /^OK (\/.+)$/.exec(line);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: a path with a control character is refused
		if (ok?.[1] !== undefined && !/[\u0000-\u001f\u007f]/.test(ok[1])) {
			return { path: ok[1] };
		}
		const err = /^ERR ([A-Z]+) (.*)$/.exec(line);
		if (err?.[1] !== undefined) {
			throw new NeoError(
				ERR_CODE[err[1]] ?? "INVALID",
				`The machine refused the file: ${told((err[2] ?? "").slice(0, 200))}`,
			);
		}
	}
	const hint = stderr.trim().split("\n")[0]?.slice(0, 200);
	throw new NeoError(
		"UNAVAILABLE",
		`The machine did not take the file${hint ? `: ${told(hint)}` : ""}`,
	);
}

/**
 * Runs the script as `child`, feeds `stream` into its standard input, and resolves with what it answered once it has
 * exited. A broken `stream` (the browser left, too much data) or an abort kills the child, and the stream's own error is what
 * the caller gets. `ssh` itself failing (exit 255) is the caller's to interpret: `onExit` sees the code and stderr first.
 */
export function driveScript(
	child: ChildProcess,
	input: {
		stream?: Readable;
		signal?: AbortSignal;
		onExit?: (code: number | null, stderr: string, stdout: string) => void;
		/** The script's answer as neod may show it. */
		shown?: (stdout: string) => string;
		/** What of the machine's own words a message may hold. */
		told?: (words: string) => string;
	},
): Promise<PasteStored> {
	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let failure: unknown;
		const grow = (current: string, chunk: Buffer) =>
			current.length < MAX_OUTPUT
				? current + chunk.toString("utf8", 0, MAX_OUTPUT)
				: current;
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = grow(stdout, chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = grow(stderr, chunk);
		});
		const kill = (error?: unknown) => {
			failure ??= error;
			child.stdin?.destroy();
			child.kill();
		};
		const stop = () =>
			kill(new NeoError("UNAVAILABLE", "The upload was stopped"));
		if (input.signal?.aborted) stop();
		else input.signal?.addEventListener("abort", stop, { once: true });
		child.once("error", (error) => kill(error));
		child.once("close", (code) => {
			input.signal?.removeEventListener("abort", stop);
			try {
				// also for a script that was stopped: how its ssh ended counts
				input.onExit?.(code, stderr, stdout);
				if (failure !== undefined) return reject(failure);
				const answer = input.shown?.(stdout) ?? stdout;
				resolve(parsePasteAnswer(answer, stderr, input.told));
			} catch (error) {
				reject(failure ?? error);
			}
		});
		const { stdin } = child;
		// The script may answer (an error) and exit before it has read everything: its input then closes under the pipe.
		stdin?.on("error", () => {});
		if (!input.stream) {
			stdin?.end();
			return;
		}
		input.stream.once("error", (error) => kill(error));
		input.stream.once("close", () => {
			// A stream that closed without ending (the request was aborted) is a broken upload, not a short file.
			if (!input.stream?.readableEnded && failure === undefined) {
				kill(new NeoError("UNAVAILABLE", "The upload was interrupted"));
			}
		});
		if (stdin) input.stream.pipe(stdin);
	});
}
