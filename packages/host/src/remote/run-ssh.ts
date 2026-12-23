import { type ChildProcess, execFile } from "node:child_process";

// How neod runs an `ssh` that ends by itself. One thing of the service's own environment must not reach it: `SHELL`. ssh runs a
// jump host as `$SHELL -c 'exec ssh ...'`, and the shell of the account `neo` is `/usr/sbin/nologin`, which runs nothing. systemd
// on Debian 13 sets no SHELL for such an account; neod does not rely on that.

const TIMEOUT_MS = 15_000;
const MAX_BUFFER = 64 * 1024 * 1024;

export interface SshRunOptions {
	/** The whole environment; missing: neod's own without `SHELL`. */
	env?: Record<string, string>;
	/**
	 * Told the process as soon as it runs. A caller that asks is also told of a process that was ended (by itself or by the
	 * time limit) as `code: -1`; for any other caller that is an error.
	 */
	started?: (pid: number | undefined, kill: () => void) => void;
	timeoutMs?: number;
	/** The time limit counts from when this resolves: a sign-in with a saved password has a limit of its own. */
	after?: Promise<void>;
	/** Output beyond this ends the program, and the call is refused. */
	maxBytes?: number;
}

export interface SshRunResult {
	code: number;
	stdout: string;
	stderr: string;
	/** The time limit ended it, though it exited with a code of its own (an ssh in its session does: 255). */
	stopped?: true;
}

/** Ends an ssh now. Its pipes go too: the ssh of a jump host under it may hold them for much longer. */
export function endSsh(child: ChildProcess): void {
	child.stdin?.destroy();
	child.stdout?.destroy();
	child.stderr?.destroy();
	child.kill("SIGKILL");
}

export function runSsh(
	file: string,
	args: string[],
	options: SshRunOptions = {},
): Promise<SshRunResult> {
	const { SHELL: _shell, ...inherited } = process.env;
	const limit = options.timeoutMs ?? TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let over = false;
		const child = execFile(
			file,
			args,
			{
				env: options.env ?? inherited,
				timeout: options.after ? 0 : limit,
				maxBuffer: options.maxBytes ?? MAX_BUFFER,
			},
			(error, stdout, stderr) => {
				over = true;
				clearTimeout(timer);
				if (!error) resolve({ code: 0, stdout, stderr });
				else if (typeof error.code === "number")
					resolve({
						code: error.code,
						stdout,
						stderr,
						...(error.killed ? { stopped: true } : {}),
					});
				else if (options.started && error.signal)
					resolve({ code: -1, stdout, stderr });
				else reject(error);
			},
		);
		options.started?.(child.pid, () => endSsh(child));
		void options.after?.then(() => {
			if (over) return;
			// as `execFile` does at its own limit
			timer = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
				child.kill("SIGTERM");
			}, limit);
		});
	});
}
