import type { ChildProcess } from "node:child_process";
import { NeoError } from "@neo/shared";

/**
 * Runs a POSIX sh program on the machine of a terminal target, as the target's login user, over the same ssh that
 * carries the sessions (`sh -c <script> neo-script <args...>`; the mock host runs it on this machine). Used by the
 * VS Code server's install, start, probe and stop (apps/server/src/vscode).
 */
export interface RunScriptOptions {
	/** The terminal target; the host when missing. */
	target?: string;
	script: string;
	/** The words after `neo-script` (`$1`, `$2`, ...). */
	args?: string[];
	/** Written to the script's standard input. */
	stdin?: string;
	/** The script is killed after this long. Default 30 s. */
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Every complete line of standard output, as it arrives (a script reports its progress this way). */
	onLine?: (line: string) => void;
	/** Lets a saved ssh server (`srv-...`) be the target; without it one is refused. */ savedServer?: true;
}

export interface RunScriptResult {
	/** The script's exit code (ssh's own failure throws instead). */
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * An `ssh -L` forward from a unix socket of this host to a unix socket of a machine (the host itself included: ssh to its
 * own login user). The local socket is made by the forward, owner-and-group only (mode 0660): the directory it lies in
 * decides who can open it. Nothing listens on a TCP port, so a local process that cannot open the socket cannot reach the
 * program behind it.
 */
export interface TunnelOptions {
	/** The terminal target: `host`, or a machine's name. */
	target: string;
	/** Absolute path of the socket to create here. An old file of that name is replaced. */
	localSocket: string;
	/** Absolute path of the socket on the machine, in a directory only its login user can enter. */
	remoteSocket: string;
	/** Lets a saved ssh server (`srv-...`) be the target; without it one is refused. */ savedServer?: true;
}

/**
 * An `ssh -N -R` forward: `remoteSocket` on the machine (made by its sshd as the login user, mode 0600 under sshd's default
 * StreamLocalBindMask) leads to `localSocket` on this host, where a neo process already listens.
 */
export interface ReverseTunnelOptions {
	/** The terminal target: `host`, or a machine's name. */
	target: string;
	/** Absolute path of the socket to make on the machine, in a directory only its login user can enter. */
	remoteSocket: string;
	/** Absolute path of the socket on this host that something already listens on. */
	localSocket: string;
}

/**
 * A socket path that goes into an ssh option: absolute, plain characters, short enough for `sun_path`. A segment may start
 * with one dot (`.local`) but is never `.` or `..`.
 */
export const SOCKET_PATH = /^(\/\.?[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;
export const SOCKET_PATH_MAX = 104;

export interface Tunnel {
	/** Ends the forward; idempotent. */
	close(): void;
	/** Called once, when the forward ended (also after `close`). `stderr` is what ssh said. */
	onExit(cb: (code: number | null, stderr: string) => void): void;
	/**
	 * What ssh has said so far (the first 8 KiB), for tests and diagnosis only: a forward that sshd refuses does not end ssh,
	 * and at the log level neo runs it ssh prints nothing about it (and says "open failed: connect failed" for a refused
	 * channel and for a missing socket alike), so nothing decides on this text.
	 */
	stderr(): string;
}

const MAX_OUTPUT = 256 * 1024;
export const DEFAULT_SCRIPT_TIMEOUT_MS = 30_000;

/**
 * Collects what `child` prints until it exits. A timeout or an abort kills it; the caller gets a `NeoError` UNAVAILABLE.
 * `ssh` itself failing (exit 255) is the caller's to interpret through `onExit`, which sees the code and stderr first.
 */
export function collectScript(
	child: ChildProcess,
	options: {
		stdin?: string;
		timeoutMs?: number;
		signal?: AbortSignal;
		onLine?: (line: string) => void;
		onExit?: (code: number | null, stderr: string) => void;
		/** What the other end is called in its failures; a saved server has a name. */
		who?: string;
	},
): Promise<RunScriptResult> {
	const late = `${options.who ?? "The machine"} did not answer in time`;
	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let pending = "";
		let failure: unknown;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const grow = (current: string, chunk: string) =>
			current.length < MAX_OUTPUT ? current + chunk : current;
		const kill = (error: unknown) => {
			failure ??= error;
			child.stdin?.destroy();
			child.kill();
		};
		const onAbort = () =>
			kill(new NeoError("UNAVAILABLE", late));
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout = grow(stdout, chunk);
			if (!options.onLine) return;
			// A machine that prints without a newline cannot make neo keep more than a line's worth.
			pending = (pending + chunk).slice(-MAX_OUTPUT);
			for (
				let at = pending.indexOf("\n");
				at >= 0;
				at = pending.indexOf("\n")
			) {
				const line = pending.slice(0, at);
				pending = pending.slice(at + 1);
				try {
					options.onLine(line);
				} catch {
					// a listener that throws does not stop the script
				}
			}
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr = grow(stderr, chunk);
		});
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });
		timer = setTimeout(
			() =>
				kill(new NeoError("UNAVAILABLE", late)),
			options.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS,
		);
		timer.unref?.();
		child.once("error", (error) => kill(error));
		child.once("close", (code) => {
			clearTimeout(timer);
			timer = undefined;
			options.signal?.removeEventListener("abort", onAbort);
			if (failure !== undefined) return reject(failure);
			if (pending !== "" && options.onLine) {
				try {
					options.onLine(pending);
				} catch {
					// see above
				}
			}
			try {
				options.onExit?.(code, stderr);
				resolve({ code: code ?? 1, stdout, stderr });
			} catch (error) {
				reject(error);
			}
		});
		const { stdin } = child;
		stdin?.on("error", () => {});
		stdin?.end(options.stdin ?? "");
	});
}

/**
 * Collects the raw bytes `child` prints (no decoding: a byte range of a file must come back exactly). More than `maxBytes`
 * (plus a short header allowance) kills the child and fails; a timeout or an abort fails like `collectScript`.
 */
export function collectBytes(
	child: ChildProcess,
	options: {
		maxBytes: number;
		timeoutMs?: number;
		signal?: AbortSignal;
		onExit?: (code: number | null, stderr: string) => void;
		who?: string;
	},
): Promise<{ code: number; stdout: Buffer; stderr: string }> {
	const who = options.who ?? "The machine";
	const late = `${who} did not answer in time`;
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let stderr = "";
		let failure: unknown;
		const limit = options.maxBytes + 128;
		const kill = (error: unknown) => {
			failure ??= error;
			child.stdin?.destroy();
			child.kill();
		};
		const onAbort = () =>
			kill(new NeoError("UNAVAILABLE", late));
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > limit) {
				kill(new Error(`${who} sent more than was asked for`));
				return;
			}
			chunks.push(chunk);
		});
		child.stderr?.on("data", (chunk: string) => {
			if (stderr.length < MAX_OUTPUT) stderr += chunk;
		});
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(
			() =>
				kill(new NeoError("UNAVAILABLE", late)),
			options.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS,
		);
		timer.unref?.();
		child.once("error", (error) => kill(error));
		child.once("close", (code) => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			if (failure !== undefined) return reject(failure);
			try {
				options.onExit?.(code, stderr);
				resolve({ code: code ?? 1, stdout: Buffer.concat(chunks), stderr });
			} catch (error) {
				reject(error);
			}
		});
		child.stdin?.on("error", () => {});
		child.stdin?.end();
	});
}
