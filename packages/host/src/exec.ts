import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { NeoError } from "@neo/shared/errors";
import type { HostExec, SpawnStream } from "./ports.js";

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

const TIMEOUT_TEXT = "did not finish in time";

/** Whether `error` is the UNAVAILABLE that `execFileResult` throws for a program it stopped after the timeout. */
export const isExecTimeout = (error: unknown): boolean =>
	error instanceof NeoError &&
	error.code === "UNAVAILABLE" &&
	error.message.endsWith(TIMEOUT_TEXT);

/**
 * Node gives a child a socket as its standard input, and opening `/dev/stdin` on a socket fails on Linux (ENXIO).
 * `virsh define --file /dev/stdin` did exactly that in a real unit. A program that is told to open it by name gets a
 * real pipe from `cat`; the arguments travel as positional parameters of the shell, never as shell text.
 *
 * The wrapper runs in a process group of its own and the timeout stops the whole group: `execFile`'s timeout would
 * stop only the shell, and `virsh` would run on and could still define a machine after the caller gave up.
 */
function runThroughCat(
	file: string,
	args: string[],
	input: string,
	timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn("sh", ["-c", 'cat | "$@"', "sh", file, ...args], {
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let size = 0;
		let timedOut = false;
		let overflow = false;
		const killGroup = () => {
			try {
				if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			} catch {
				// already gone
			}
		};
		// 0: no wall timeout (the caller's abort signal ends the call)
		const timer =
			timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						killGroup();
					}, timeoutMs)
				: undefined;
		// The streams decode as text: a character split over two chunks is put back together.
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		const collect = (which: "out" | "err") => (chunk: string) => {
			size += Buffer.byteLength(chunk);
			if (size > MAX_BUFFER) {
				overflow = true;
				killGroup();
				return;
			}
			if (which === "out") stdout += chunk;
			else stderr += chunk;
		};
		child.stdout.on("data", collect("out"));
		child.stderr.on("data", collect("err"));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(
				new NeoError("UNAVAILABLE", `could not run ${file}: ${error.message}`),
			);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			if (timedOut)
				return reject(new NeoError("UNAVAILABLE", `${file} ${TIMEOUT_TEXT}`));
			if (overflow)
				return reject(
					new NeoError(
						"UNAVAILABLE",
						`could not run ${file}: output too large`,
					),
				);
			// The shell could not find the program: the same answer as for a missing program run directly.
			if (code === 127 && /not found/i.test(stderr))
				return reject(new NeoError("UNAVAILABLE", `${file} is not installed`));
			if (code === null)
				return reject(
					new NeoError(
						"UNAVAILABLE",
						`could not run ${file}: stopped (${signal ?? "signal"})`,
					),
				);
			resolve({ code, stdout, stderr });
		});
		// A program that reads its standard input must see the end of it.
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

/**
 * Runs a program to the end with an argv (never a shell); a non-zero exit is a result, not a throw. A program that
 * is missing, or that does not finish in time, is UNAVAILABLE.
 */
export const execFileResult: HostExec = (file, args, opts) => {
	const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (opts?.input !== undefined && args.includes("/dev/stdin"))
		return runThroughCat(file, args, opts.input, timeoutMs);
	return new Promise((resolve, reject) => {
		const child = execFile(
			file,
			args,
			{
				encoding: "utf8",
				maxBuffer: MAX_BUFFER,
				timeout: timeoutMs,
				// `env` is the whole environment of the child; without it the server's is inherited.
				...(opts?.env ? { env: opts.env } : {}),
				...(opts?.signal ? { signal: opts.signal } : {}),
			},
			(error, stdout, stderr) => {
				if (!error) return resolve({ code: 0, stdout, stderr });
				const failure = error as NodeJS.ErrnoException & {
					killed?: boolean;
					signal?: string | null;
				};
				if (failure.code === "ENOENT")
					return reject(
						new NeoError("UNAVAILABLE", `${file} is not installed`),
					);
				if (failure.name === "AbortError" || failure.code === "ABORT_ERR")
					return reject(new NeoError("UNAVAILABLE", `${file} was cancelled`));
				if (failure.killed || failure.signal)
					return reject(new NeoError("UNAVAILABLE", `${file} ${TIMEOUT_TEXT}`));
				if (typeof failure.code === "number")
					return resolve({ code: failure.code, stdout, stderr });
				reject(
					new NeoError(
						"UNAVAILABLE",
						`could not run ${file}: ${failure.message}`,
					),
				);
			},
		);
		// A program that reads its standard input must see the end of it.
		child.stdin?.on("error", () => {});
		child.stdin?.end(opts?.input ?? "");
	});
};

/**
 * Starts a long-running program with an argv and streams its stdout; stderr is dropped unless `opts.stderr` asks for it
 * as a second stream. `opts.env` is the child's entire environment.
 */
export const spawnStream: SpawnStream = (file, args, opts) => {
	// stdout is always a pipe; the type of the options only says so for literal stdio arrays
	const child = spawn(file, args, {
		stdio: [
			opts?.stdin ? "pipe" : "ignore",
			"pipe",
			opts?.stderr ? "pipe" : "ignore",
		],
		...(opts?.env ? { env: opts.env } : {}),
		...(opts?.group ? { detached: true } : {}),
	}) as ChildProcessByStdio<Writable | null, Readable, Readable | null>;
	let exited = false;
	const listeners: ((code: number | null) => void)[] = [];
	const finish = (code: number | null) => {
		if (exited) return;
		exited = true;
		for (const listener of listeners) listener(code);
	};
	child.on("exit", (code) => finish(code));
	// ENOENT and friends: the program never ran.
	child.on("error", () => finish(null));
	return {
		stdout: child.stdout,
		...(opts?.stderr && child.stderr ? { stderr: child.stderr } : {}),
		...(opts?.stdin && child.stdin ? { stdin: child.stdin } : {}),
		kill: () => {
			if (!opts?.group || child.pid === undefined) child.kill("SIGTERM");
			else if (!exited)
				try {
					process.kill(-child.pid, "SIGTERM");
				} catch {
					// the last of the group has just ended
				}
		},
		onExit: (cb) => {
			if (exited) queueMicrotask(() => cb(null));
			else listeners.push(cb);
		},
	};
};
