import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import { NeoError } from "@neo/shared";
import type {
	HostShell,
	HostShellResult,
	HostShellRun,
	HostSshIdentity,
} from "../ports.js";
import { remoteCommand } from "../quote.js";
import { sshArgs } from "./terminal.js";

// The Assistant's host shell (spec 5, "Host shell"): one command as the login user, over the same local ssh the terminal uses (the
// vault's key, the pinned host key, `restrict,pty,port-forwarding` on the key: `restrict` refuses a pty and forwards, not a command,
// so the plain exec the terminal's own tmux calls use is allowed here too; nothing about the key's options is relaxed).
//
// The command is one argument of a fixed wrapper script, never part of the script's text. The wrapper starts it as a job of its own
// (`set -m`: its own process group, the group id is the job's pid), with a clean environment and `/dev/null` as input, writes the pid to
// a file named after the call's UUID, and waits. Stop and the time limit send the signal to the whole group through a second ssh call
// that reads that file (TERM, then KILL after a grace period), and the call returns only when the group is gone or after 8 s.

/** The longest a command may run. */
export const HOST_SHELL_MAX_TIMEOUT_MS = 900_000;
/** The default time limit of a command. */
export const HOST_SHELL_DEFAULT_TIMEOUT_MS = 120_000;
/** How many bytes of output come back unless the caller asks for less. */
export const HOST_SHELL_OUTPUT_BYTES = 64 * 1024;
export const HOST_SHELL_MAX_COMMAND_CHARS = 100_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_CWD_CHARS = 4096;

const LOGIN_USER = /^[a-z_][a-z0-9_.-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: a folder name with a control character is refused
const CWD = /^\/[^\u0000-\u001f\u007f]*$/;
/** `ssh` itself failed (connection or authentication), as opposed to the command. */
const SSH_FAILED = 255;

/** Where the groups' pid files are kept on the host unless a test says otherwise: a folder under the login user's home. */
const DEFAULT_PID_DIR = "~/.cache/neo-assistant";

/**
 * What the wrapper writes to its own standard error (the ssh's standard error, never the command's: that goes to standard output)
 * as its first act. An exit 255 with this marker is the command's own; without it, `ssh` itself failed before the wrapper started.
 */
export const STARTED_MARKER = "neo-host-shell-started";

/**
 * Runs the command. Arguments: `$1` the pid file (`~/` stands for the home), `$2` the folder (empty for the home), `$3` the command,
 * `$4` the host's own time limit in seconds. The command's own text is only ever `"$3"`. Output of the command (standard output and
 * error together) is the wrapper's standard output.
 *
 * The pid file's folder must be a real folder (not a symlink) of this user with mode 700: it is made when missing, else checked, and
 * the file is created before the command starts. If any of it fails the command never runs (exit 125, with the reason).
 *
 * The host's time limit (`$4`) is the last defence when neo-server is gone and nothing sends the signals: the wrapper ends the group
 * itself (TERM, then KILL 3 s later). It is longer than the call's own limit, which the server enforces first.
 *
 * Whatever the command left running in its group when it ended (a background job) is ended too: the call must not hang on a pipe that
 * a daemon holds open. Work that has to live on is started in a group of its own (`setsid`), which this does not reach.
 */
export const RUN_SCRIPT = `
f=$1
case "$f" in "~/"*) f=$HOME/\${f#"~/"} ;; esac
printf '%s\\n' ${STARTED_MARKER} >&2
d=\${f%/*}
if ! { mkdir -p -m 700 -- "$d" 2>/dev/null && [ -n "$(find "$d" -maxdepth 0 -type d -perm 700 -user "$(id -u)" 2>/dev/null)" ]; }; then
	printf 'neod: the folder %s for the process files is not a private folder of this user\\n' "$d"; exit 125
fi
( umask 077; set -C; : > "$f" ) 2>/dev/null || { printf 'neod: the process file %s cannot be created\\n' "$f"; exit 125; }
if [ -n "$2" ]; then
	cd -- "$2" 2>/dev/null || { rm -f "$f"; printf 'neod: the folder %s cannot be opened\\n' "$2"; exit 125; }
fi
lim=$4
case "$lim" in ''|*[!0-9]*|0) lim=900 ;; esac
set -m
me=$(id -un)
env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME="$HOME" USER="$me" LOGNAME="$me" LANG=C.UTF-8 TERM=dumb bash -c "$3" neo-command </dev/null 2>&1 &
pid=$!
# Set only now, so the command (started above) keeps the default SIGPIPE. If sshd has closed the channel (neo-server gone), a write of
# the shell's own (a job report) must not end the wrapper before it has cleaned up, and the watchdog below inherits it.
trap '' PIPE
if ! { printf '%s\\n' "$pid" > "$f"; } 2>/dev/null; then
	kill -s KILL -- "-$pid" 2>/dev/null
	wait "$pid" 2>/dev/null
	rm -f "$f"
	printf 'neod: the process file %s cannot be written\\n' "$f"; exit 125
fi
(
	s=
	# When neo-server is gone, sshd has closed the channel: a write to it must not end this subshell before it signals. It ignores PIPE
	# (inherited from the wrapper, set again here on purpose), signals first, and only then says so (the message is best effort).
	trap '' PIPE
	trap 'kill "$s" 2>/dev/null; exit 0' TERM
	sleep "$lim" >/dev/null 2>&1 </dev/null & s=$!
	wait "$s"
	kill -s TERM -- "-$pid" 2>/dev/null
	printf 'neod: the time limit on the host (%s s) ran out, the command is ended\\n' "$lim" 2>/dev/null
	sleep 3
	kill -s KILL -- "-$pid" 2>/dev/null
) </dev/null &
watchdog=$!
wait "$pid"
code=$?
kill "$watchdog" 2>/dev/null
if kill -0 -- "-$pid" 2>/dev/null; then
	kill -s TERM -- "-$pid" 2>/dev/null
	sleep 1
	kill -s KILL -- "-$pid" 2>/dev/null
fi
rm -f "$f"
exit "$code"
`;

/**
 * Sends a signal to the process group of a call. `$1` the pid file, `$2` TERM or KILL. Exit 0: sent; 3: no pid file (not started yet,
 * already over, or not a plain file); 4: the group is gone (or the pid is not the leader of a group, a pid that was reused); 5: the file
 * is not this user's; 6: the group cannot be checked (no ps). Nothing is signalled unless the file is this user's plain file and its
 * pid leads a process group of its own, as the wrapper's job does.
 */
export const KILL_SCRIPT = `
f=$1
case "$f" in "~/"*) f=$HOME/\${f#"~/"} ;; esac
[ -f "$f" ] && [ ! -L "$f" ] || exit 3
[ -O "$f" ] || exit 5
pid=$(cat "$f" 2>/dev/null) || exit 3
case "$pid" in ''|*[!0-9]*|0|1) exit 3 ;; esac
command -v ps >/dev/null 2>&1 || exit 6
pg=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')
[ "$pg" = "$pid" ] || { rm -f "$f"; exit 4; }
kill -s "$2" -- "-$pid" 2>/dev/null || { rm -f "$f"; exit 4; }
[ "$2" = KILL ] && rm -f "$f"
exit 0
`;

/** A started `ssh` (or, in a test, a local stand-in) and what to do when it is over. */
export interface HostShellConnection {
	child: ChildProcess;
	/** Releases what the start lent (the key files). Called once the child is over. */
	done(): Promise<void>;
}

export interface RealHostShellOptions {
	/** `NEO_LOGIN_USER`. */
	loginUser: string;
	identity: HostSshIdentity;
	/** Starts the remote command string. Default: `ssh` to localhost with the vault's key. A seam for tests. */
	connect?: (remote: string) => Promise<HostShellConnection>;
	/** How long TERM has before KILL follows. Default 3 s. */
	graceMs?: number;
	/** How long KILL has before the local ssh is cut. Default 2.5 s. */
	killMs?: number;
	/** The most a stop waits in all. Default 8 s. */
	exitWaitMs?: number;
	/** How soon a signal is sent again while the group's pid file is not there yet. Default 100 ms. */
	retryMs?: number;
	/** More output than this ends the call (status `flooded`). Default 64 MiB. */
	maxTotalBytes?: number;
	/**
	 * The folder of the files with the groups' pids (on the host): made with mode 700 when missing, refused when it is not a private
	 * folder of the login user. Default `~/.cache/neo-assistant` (`~/` is the login user's home). A seam for tests.
	 */
	pidDir?: string;
	/** Seconds the host's own limit lies beyond the call's time limit. Default 15. A seam for tests. */
	ceilingGraceSec?: number;
}

/** The last `cap` bytes that were pushed, and how many were pushed in all. */
function tailOf(cap: number) {
	const chunks: Buffer[] = [];
	let kept = 0;
	let total = 0;
	return {
		push(chunk: Buffer) {
			total += chunk.length;
			chunks.push(chunk);
			kept += chunk.length;
			while (chunks.length > 1 && kept - (chunks[0]?.length ?? 0) >= cap)
				kept -= chunks.shift()?.length ?? 0;
		},
		get total() {
			return total;
		},
		bytes(): Buffer {
			return Buffer.concat(chunks).subarray(-cap);
		},
	};
}

const ANSI =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal control sequences is the point
	/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Text for the model and the page: UTF-8 (a cut at the start dropped), line ends as `\n`, no terminal control codes. */
export function printable(bytes: Buffer, truncated: boolean): string {
	let text = new TextDecoder("utf-8").decode(bytes);
	if (truncated) text = text.replace(/^�+/, "");
	return text.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(CONTROL, "");
}

function exitOf(child: ChildProcess): Promise<number | null> {
	return new Promise((resolve) => {
		child.once("error", () => resolve(null));
		child.once("close", (code) => resolve(code));
	});
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

function check(run: HostShellRun): void {
	const refuse = (message: string): never => {
		throw new NeoError("INVALID", message);
	};
	if (!UUID.test(run.id)) refuse("The call needs a UUID.");
	if (
		typeof run.command !== "string" ||
		run.command.trim() === "" ||
		run.command.length > HOST_SHELL_MAX_COMMAND_CHARS ||
		run.command.includes("\0")
	)
		refuse("The command is empty, too long or has a NUL.");
	if (
		run.cwd !== undefined &&
		(run.cwd.length > MAX_CWD_CHARS || !CWD.test(run.cwd))
	)
		refuse("The folder must be an absolute path.");
	if (
		!Number.isInteger(run.timeoutMs) ||
		run.timeoutMs < 1 ||
		run.timeoutMs > HOST_SHELL_MAX_TIMEOUT_MS
	)
		refuse("The time limit is out of range.");
	if (
		!Number.isInteger(run.maxOutputBytes) ||
		run.maxOutputBytes < 1 ||
		run.maxOutputBytes > MAX_OUTPUT_BYTES
	)
		refuse("The output limit is out of range.");
}

/** What `ssh` itself failing is told as: printable ASCII, the first line, cut (the text may come from the command's own exit 255). */
function sshFailure(stderr: string): NeoError {
	const said = stderr
		.replace(/[^\x20-\x7e\n]/g, "?")
		.trim()
		.split("\n")[0]
		?.slice(0, 200);
	return new NeoError(
		"UNAVAILABLE",
		`The host shell could not be reached over ssh: ${said || "no reason given"}`,
	);
}

export function createRealHostShell(options: RealHostShellOptions): HostShell {
	const { loginUser, identity } = options;
	if (!LOGIN_USER.test(loginUser))
		throw new Error(`not a valid login user name: ${loginUser}`);
	const graceMs = options.graceMs ?? 3000;
	const killMs = options.killMs ?? 2500;
	const exitWaitMs = options.exitWaitMs ?? 8000;
	const retryMs = options.retryMs ?? 100;
	const maxTotalBytes = options.maxTotalBytes ?? 64 * 1024 * 1024;
	const pidDir = options.pidDir ?? DEFAULT_PID_DIR;
	if (!(CWD.test(pidDir) || pidDir === DEFAULT_PID_DIR))
		throw new Error("the pid folder must be an absolute path");
	const ceilingGraceSec = options.ceilingGraceSec ?? 15;
	if (!Number.isInteger(ceilingGraceSec) || ceilingGraceSec < 0)
		throw new Error("the ceiling margin must be a whole number of seconds");

	const connect =
		options.connect ??
		(async (remote: string): Promise<HostShellConnection> => {
			const target = { host: "localhost", port: 22, user: loginUser };
			const files = await identity.open(target);
			try {
				const child = spawnChild(
					"ssh",
					sshArgs({ ...target, alias: null }, files, false, remote, ["-T"]),
					{
						stdio: ["ignore", "pipe", "pipe"],
						// Nothing of the server's environment reaches ssh (no agent socket, no variable).
						env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
					},
				);
				return { child, done: () => files.dispose() };
			} catch (error) {
				await files.dispose();
				throw error;
			}
		});

	/** Sends TERM or KILL to the group of a call. The exit code of the signalling script, or null when it could not be run. */
	async function signalGroup(
		pidFile: string,
		signal: "TERM" | "KILL",
	): Promise<number | null> {
		let connection: HostShellConnection | undefined;
		try {
			connection = await connect(
				remoteCommand(
					"sh",
					"-c",
					KILL_SCRIPT,
					"neo-host-kill",
					pidFile,
					signal,
				),
			);
			const { child } = connection;
			child.stdout?.resume();
			child.stderr?.resume();
			const exited = exitOf(child);
			const code = await Promise.race([exited, sleep(5000).then(() => null)]);
			if (code === null) child.kill("SIGKILL");
			return code;
		} catch {
			return null;
		} finally {
			await connection?.done().catch(() => undefined);
		}
	}

	return {
		async run(run) {
			check(run);
			if (run.signal.aborted)
				return {
					status: "stopped",
					exitCode: null,
					output: "",
					outputBytes: 0,
					truncated: false,
					ended: true,
				};
			const pidFile = `${pidDir}/neo-assistant-${run.id}.pid`;
			const remote = remoteCommand(
				"bash",
				"-c",
				RUN_SCRIPT,
				"neo-host-shell",
				pidFile,
				run.cwd ?? "",
				run.command,
				// The host's own limit, in case this process is gone before it can end the command.
				String(Math.ceil(run.timeoutMs / 1000) + ceilingGraceSec),
			);
			const connection = await connect(remote);
			const { child } = connection;
			try {
				const out = tailOf(run.maxOutputBytes);
				// What changes while the call runs, in one object (the closures below write it).
				const state: {
					sshStderr: string;
					/** The process is over and its pipes are drained (or given up on after its exit). */
					closed: boolean;
					/** The ssh process has exited (its pipes may still be draining). */
					exited: boolean;
					/** We had to cut the connection ourselves: the group on the host is not confirmed gone. */
					cut: boolean;
					exitCode: number | null;
					reason?: "timeout" | "stopped" | "flooded";
				} = {
					sshStderr: "",
					closed: false,
					exited: false,
					cut: false,
					exitCode: null,
				};

				let over: () => void = () => undefined;
				const finished = new Promise<void>((resolve) => {
					over = resolve;
				});
				child.once("error", () => {
					state.closed = true;
					over();
				});
				child.once("exit", (code) => {
					state.exited = true;
					state.exitCode = code;
					// A group member that still holds the pipe must not keep the call: the pipes get a moment to drain.
					setTimeout(() => {
						state.closed = true;
						over();
					}, 1000).unref();
				});
				child.once("close", (code) => {
					state.exitCode = code ?? state.exitCode;
					state.closed = true;
					over();
				});
				/** True when the process is over, within `ms`. */
				const waitClosed = (ms: number) =>
					Promise.race([
						finished.then(() => true),
						sleep(ms).then(() => false),
					]);

				child.stdout?.on("data", (chunk: Buffer) => {
					out.push(chunk);
					if (out.total > maxTotalBytes) stop("flooded");
				});
				child.stderr?.on("data", (chunk: Buffer) => {
					if (state.sshStderr.length < 8192)
						state.sshStderr += chunk.toString("utf8");
				});

				/** Ends the group: TERM, KILL after the grace period, the local ssh cut at the end; never longer than `exitWaitMs`. */
				async function end(): Promise<void> {
					const started = Date.now();
					const phases = [
						{ signal: "TERM" as const, until: started + graceMs },
						{ signal: "KILL" as const, until: started + graceMs + killMs },
					];
					for (const phase of phases) {
						let sent = false;
						while (!state.closed && Date.now() < phase.until) {
							if (!sent) {
								const code = await Promise.race([
									signalGroup(pidFile, phase.signal),
									sleep(Math.max(0, phase.until - Date.now())).then(() => null),
								]);
								// Sent, or the group is gone already: give it the rest of the period. Otherwise (no pid file yet, ssh busy) try again soon.
								if (code === 0 || code === 4) sent = true;
							}
							await waitClosed(
								sent ? Math.max(0, phase.until - Date.now()) : retryMs,
							);
						}
						if (state.closed) return;
					}
					// The group could not be reached: cut the connection, and give the exit a last moment.
					state.cut = true;
					child.kill("SIGKILL");
					await waitClosed(Math.max(0, started + exitWaitMs - Date.now()));
					// Gave up if it is still not over.
					over();
				}
				let ending: Promise<void> | undefined;
				function stop(why: "timeout" | "stopped" | "flooded") {
					if (state.reason !== undefined || state.closed) return;
					state.reason = why;
					ending = end();
				}

				const onAbort = () => stop("stopped");
				run.signal.addEventListener("abort", onAbort, { once: true });
				const timer = setTimeout(() => stop("timeout"), run.timeoutMs);
				timer.unref();
				if (run.signal.aborted) onAbort();

				try {
					await finished;
					await ending;
				} finally {
					clearTimeout(timer);
					run.signal.removeEventListener("abort", onAbort);
					child.stdout?.destroy();
					child.stderr?.destroy();
				}
				// ssh itself failed before the wrapper started (it prints its marker first): nothing of the command ran. Without the marker
				// the 255 is ssh's; with it, the command's own exit code (`ssh nas uptime` failing, say) and its output are the answer.
				if (
					state.exitCode === SSH_FAILED &&
					state.reason === undefined &&
					!state.sshStderr.includes(STARTED_MARKER)
				)
					throw sshFailure(state.sshStderr);

				const bytes = out.bytes();
				const truncated = out.total > bytes.length;
				const result: HostShellResult = {
					status: state.reason ?? "exited",
					exitCode: state.exitCode,
					output: printable(bytes, truncated),
					outputBytes: out.total,
					truncated,
					ended: state.exited && !state.cut,
				};
				return result;
			} finally {
				await connection.done().catch(() => undefined);
			}
		},
	};
}
