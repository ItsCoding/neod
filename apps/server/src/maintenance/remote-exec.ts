import type { TerminalDriver } from "@neo/host";

const MAX_CAPTURE = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

export interface RemoteResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * Runs one short command in a VM over neo's enrolled ssh account and waits for it (output capped, ended after `timeoutMs`).
 * Auto-update uses it for the sudo check, the fresh package list, the boot id and the reboot. A connection that cannot be
 * made, or does not answer, throws; a command that exits non-zero is a result.
 */
export function createRemoteExec(
	terminal: Required<Pick<TerminalDriver, "spawnRemote">>,
	timeoutMs = DEFAULT_TIMEOUT_MS,
): (
	machineName: string,
	argv: string[],
	opts?: { timeoutMs?: number },
) => Promise<RemoteResult> {
	return async (machineName, argv, opts) => {
		const proc = await terminal.spawnRemote({
			target: machineName,
			command: argv,
		});
		let stdout = "";
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			if (stdout.length < MAX_CAPTURE) stdout += chunk;
		});
		proc.stdin.end();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<"timeout">((resolve) => {
			timer = setTimeout(
				() => resolve("timeout"),
				opts?.timeoutMs ?? timeoutMs,
			);
		});
		const exit = await Promise.race([proc.exited, timedOut]).finally(() =>
			clearTimeout(timer),
		);
		if (exit === "timeout") {
			proc.kill();
			throw new Error(`${machineName} did not answer in time`);
		}
		if (exit.failure) throw new Error(exit.failure.message);
		return { code: exit.code ?? 1, stdout, stderr: exit.stderr };
	};
}
