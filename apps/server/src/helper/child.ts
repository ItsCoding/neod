import { spawn } from "node:child_process";
import { NeoError } from "@neo/shared";

// The two things every helper operation that runs a program needs, written once: a child runner with a kill timer and
// an output cap, and the probe of a mount point that cannot hang the helper. limits.ts re-exports both, so later
// operations (mounts, block devices) import them from there. This file imports no limits itself (limits.ts imports it).

/** A hung network mount blocks `stat -f` for as long as the server is gone; the probe is killed after this. */
export const PROBE_TIMEOUT_MS = 5000;
export const STAT_BIN = "/usr/bin/stat";

export interface ChildCall {
	/** An absolute path chosen by the helper, never by the caller of the operation. */
	file: string;
	args: string[];
	/** An open, already checked file; the child sees it as fd 3 (`/dev/fd/3`), so no path is opened a second time. */
	fd?: number;
	timeoutMs: number;
	maxOutputBytes: number;
	/**
	 * Keep this many bytes of the program's stderr and return them as `stderr` (default: none; stderr is dropped). Only for a
	 * program whose first error line the helper may show the owner, or whose warnings it has to read; the text is plain data,
	 * cut to this size.
	 */
	stderrBytes?: number;
	/** The program's name in error messages (`<label> did not finish in time`); never its output. */
	label: string;
}
/** What a call that was killed at its limit says; `host.neod.restart` tells it from other failures by these words. */
export const didNotFinish = (label: string) =>
	`${label} did not finish in time`;
export type RunChild = (
	call: ChildCall,
) => Promise<{ code: number | null; stdout: string; stderr?: string }>;

/**
 * Runs a program with an argv (never a shell), a minimal environment, no input, a time limit (SIGKILL) and a cap on its
 * output. stderr is read so the pipe never fills and is dropped (it can name paths and goes to nobody), unless the call asks
 * for `stderrBytes`: then that many bytes of it come back as `stderr`.
 */
export const runChild: RunChild = (call) =>
	new Promise((resolve, reject) => {
		const child = spawn(call.file, call.args, {
			stdio: [
				"ignore",
				"pipe",
				"pipe",
				...(call.fd === undefined ? [] : [call.fd]),
			],
			env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
		});
		const chunks: Buffer[] = [];
		let size = 0;
		let failed: NeoError | null = null;
		const stop = (error: NeoError) => {
			if (failed) return;
			failed = error;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(
			() => stop(new NeoError("UNAVAILABLE", didNotFinish(call.label))),
			call.timeoutMs,
		);
		child.stdout?.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > call.maxOutputBytes)
				stop(new NeoError("INVALID", `${call.label} printed too much`));
			else chunks.push(chunk);
		});
		const errChunks: Buffer[] = [];
		let errSize = 0;
		const errMax = call.stderrBytes ?? 0;
		let errCut = false;
		child.stderr?.on("data", (chunk: Buffer) => {
			// Always read so the pipe never fills; keep only what the caller asked for.
			const part = chunk.subarray(0, Math.max(0, errMax - errSize));
			if (part.length < chunk.length) errCut = true;
			errSize += part.length;
			if (part.length > 0) errChunks.push(part);
		});
		child.on("error", () => {
			clearTimeout(timer);
			reject(new NeoError("UNAVAILABLE", `${call.label} could not be started`));
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (failed) return reject(failed);
			resolve({
				code,
				stdout: Buffer.concat(chunks).toString("utf8"),
				...(errMax > 0 && {
					// Cut at a byte limit: a character cut in half at the end is left out, not shown as U+FFFD.
					stderr: errCut
						? new TextDecoder().decode(Buffer.concat(errChunks), {
								stream: true,
							})
						: Buffer.concat(errChunks).toString("utf8"),
				}),
			});
		});
	});

export interface MountProbe {
	/** The file system type as stat names it (`nfs`, `ext2/ext3`, `xfs`). */
	type: string;
	sizeBytes: number;
	freeBytes: number;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * `stat -f` on a path, killed after 5 s. A mount whose server has gone makes `stat -f` hang in the kernel; this answers
 * UNAVAILABLE instead of holding a helper connection. The path must be absolute and plain text; the caller has already
 * confined it (this checks the shape only).
 */
export async function probeMount(
	path: string,
	opts: { run?: RunChild } = {},
): Promise<MountProbe> {
	if (!path.startsWith("/") || path.length > 4096 || CONTROL.test(path))
		throw new NeoError("INVALID", "Not a plain absolute path");
	const run = opts.run ?? runChild;
	let out: { code: number | null; stdout: string };
	try {
		out = await run({
			file: STAT_BIN,
			args: ["-f", "-c", "%T %S %b %a", "--", path],
			timeoutMs: PROBE_TIMEOUT_MS,
			maxOutputBytes: 4096,
			label: "stat",
		});
	} catch (error) {
		if (error instanceof NeoError && error.code === "UNAVAILABLE")
			throw new NeoError("UNAVAILABLE", "The mount did not answer in time");
		throw error;
	}
	if (out.code !== 0) throw new NeoError("NOT_FOUND", "Nothing there to read");
	const match = /^(\S{1,64}) (\d+) (\d+) (\d+)\n?$/.exec(out.stdout);
	if (!match) throw new NeoError("INVALID", "stat gave no readable answer");
	const block = Number(match[2]);
	return {
		type: match[1] as string,
		sizeBytes: block * Number(match[3]),
		freeBytes: block * Number(match[4]),
	};
}
