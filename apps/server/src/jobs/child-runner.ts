import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { JobRunner, JobSnapshot, JobSpec } from "@neo/host";
import { NeoError } from "@neo/shared";
import {
	closeQuietly,
	jobDirExists,
	openLog,
	readPid,
	readProgress,
	readStatus,
	writePid,
	writeStatus,
} from "./files.js";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What a job process may inherit from the server: enough to find `node`, nothing else. */
const INHERITED_ENV = ["PATH", "HOME", "LANG", "TMPDIR"] as const;

/** Linux: the process's state letter and start time (field 22 of /proc/<pid>/stat), or null where /proc is missing. */
function procStat(pid: number): { state: string; startTime: string } | null {
	try {
		const text = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The command name is in parentheses and may contain spaces or ")": the fields start after the last one.
		const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
		const state = fields[0];
		const startTime = fields[19];
		return state && startTime ? { state, startTime } : null;
	} catch {
		return null;
	}
}

/** Whether `pid` is a live process, and the one that was started (a reused pid has another start time). */
function isAlive(pid: number, startTime: string | null): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	const stat = procStat(pid);
	if (!stat) return true;
	if (stat.state === "Z" || stat.state === "X") return false;
	return startTime === null || stat.startTime === startTime;
}

/** The recorded pid now belongs to a different process (its start time changed): never signal it. */
function reused(pid: { pid: number; startTime: string | null }): boolean {
	const stat = procStat(pid.pid);
	return (
		stat !== null && pid.startTime !== null && stat.startTime !== pid.startTime
	);
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		// ESRCH: nothing left. EPERM: only macOS answers so for the group of a leader that exited and is not reaped
		// yet. On Linux it means a live member that may not be signalled, which must not look like success.
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return;
		if (code === "EPERM" && process.platform === "darwin") return;
		throw error;
	}
}

/**
 * Runs a job as a detached child of the server (mock host, development, `NEO_JOB_RUNNER=child`). The child gets its
 * own process group, writes its output straight to the job's `log` file, and keeps running when the server exits;
 * a new runner finds it again through the job directory's `pid`, `progress` and `status` files.
 */
export class ChildRunner implements JobRunner {
	private readonly root: string;
	private readonly killGraceMs: number;
	private readonly onError?: (error: unknown) => void;

	constructor(opts: {
		root: string;
		killGraceMs?: number;
		onError?: (error: unknown) => void;
	}) {
		this.root = opts.root;
		this.onError = opts.onError;
		this.killGraceMs = opts.killGraceMs ?? 5000;
	}

	async start(spec: JobSpec): Promise<void> {
		const [file, ...args] = spec.argv;
		if (!file) throw new NeoError("INVALID", "a job needs a program to run");
		const env: Record<string, string> = {};
		for (const name of INHERITED_ENV) {
			const value = process.env[name];
			if (value !== undefined) env[name] = value;
		}
		for (const [name, value] of Object.entries(spec.env ?? {})) {
			if (!ENV_NAME.test(name) || value.includes("\0"))
				throw new NeoError("INVALID", "invalid job environment");
			env[name] = value;
		}
		const logFd = openLog(this.root, spec.id);
		try {
			const child = spawn(file, args, {
				detached: true,
				stdio: ["ignore", logFd, logFd],
				env,
			});
			await new Promise<void>((resolve, reject) => {
				child.once("spawn", resolve);
				child.once("error", reject);
			}).catch((error: unknown) => {
				throw new NeoError(
					"UNAVAILABLE",
					`could not start the job: ${error instanceof Error ? error.message : "unknown error"}`,
				);
			});
			const pid = child.pid;
			if (pid === undefined)
				throw new NeoError("UNAVAILABLE", "could not start the job");
			writePid(this.root, spec.id, pid, procStat(pid)?.startTime ?? null);
			child.unref();
		} finally {
			closeQuietly(logFd);
		}
	}

	async attach(id: string): Promise<JobSnapshot | null> {
		if (!jobDirExists(this.root, id)) return null;
		const progress = readProgress(this.root, id);
		const status = readStatus(this.root, id);
		if (status) {
			return {
				id,
				state: status.state,
				progress:
					status.state === "succeeded" ? 100 : (progress?.progress ?? null),
				message: status.message,
			};
		}
		const pid = readPid(this.root, id);
		if (pid && isAlive(pid.pid, pid.startTime)) {
			return {
				id,
				state: "running",
				progress: progress?.progress ?? null,
				message: progress?.message ?? "",
			};
		}
		return {
			id,
			state: "interrupted",
			progress: progress?.progress ?? null,
			message: "The job process ended without a result",
		};
	}

	async cancel(id: string): Promise<void> {
		// The status goes first: whoever writes it first has the last word, so the job's own exit cannot turn
		// "cancelled" into some other failure.
		writeStatus(this.root, id, {
			state: "failed",
			message: "cancelled",
			result: null,
		});
		const pid = readPid(this.root, id);
		if (!pid || reused(pid)) return;
		// The leader may be gone while a grandchild lingers: the group is signalled either way.
		signalGroup(pid.pid, "SIGTERM");
		const timer = setTimeout(() => {
			// A throw inside a timer would crash the server: report it and leave the process to the operator.
			try {
				if (!reused(pid)) signalGroup(pid.pid, "SIGKILL");
			} catch (error) {
				this.onError?.(error);
			}
		}, this.killGraceMs);
		timer.unref();
	}
}
