import {
	appendFileSync,
	closeSync,
	existsSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BoxCredentials, JobId, JobStep } from "@neo/shared";
import { z } from "zod";
import { redact } from "./redact.js";

// A job's directory: <root>/<id>/{params.json,progress,status,log,pid}. Directory 0700, files 0600.

const Progress = z.object({
	progress: z.number().min(0).max(100).nullable(),
	message: z.string(),
	steps: z.array(JobStep),
});
export type JobProgress = z.infer<typeof Progress>;

const Status = z.object({
	state: z.enum(["succeeded", "failed"]),
	message: z.string(),
	result: z.record(z.string(), z.unknown()).nullable(),
});
export type JobStatus = z.infer<typeof Status>;

/** The only way an id becomes a path: 12 chars of `[a-z0-9]`, so no separator and no `..` can get in. */
function checkedId(id: string): string {
	if (!JobId.safeParse(id).success) throw new Error("invalid job id");
	return id;
}

export function jobDir(root: string, id: string): string {
	return join(root, checkedId(id));
}

function ensureDir(root: string, id: string): string {
	const dir = jobDir(root, id);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

function writeAtomic(dir: string, name: string, text: string): void {
	const tmp = join(dir, `${name}.tmp`);
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, join(dir, name));
}

function readText(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function readJson<T>(path: string, schema: z.ZodType<T>): T | null {
	const text = readText(path);
	if (text === null) return null;
	try {
		const parsed = schema.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export function writeParams(root: string, id: string, params: unknown): void {
	writeAtomic(ensureDir(root, id), "params.json", JSON.stringify(params));
}

export function readParams(root: string, id: string): unknown {
	const text = readText(join(jobDir(root, id), "params.json"));
	if (text === null) throw new Error(`no parameters for job ${id}`);
	return JSON.parse(text);
}

/** Atomic: written to `progress.tmp`, then renamed, so a reader never sees half a file. */
export function writeProgress(
	root: string,
	id: string,
	progress: JobProgress,
): void {
	writeAtomic(ensureDir(root, id), "progress", JSON.stringify(progress));
}

export function readProgress(root: string, id: string): JobProgress | null {
	return readJson(join(jobDir(root, id), "progress"), Progress);
}

/**
 * The final word on a job, written once: atomic, and a second call changes nothing (returns false). The first
 * writer wins, so a cancel that claims the status before the job's own exit keeps `cancelled`.
 */
export function writeStatus(
	root: string,
	id: string,
	status: JobStatus,
): boolean {
	const dir = ensureDir(root, id);
	const tmp = join(dir, `status.${process.pid}.tmp`);
	writeFileSync(tmp, JSON.stringify(status), { mode: 0o600 });
	try {
		linkSync(tmp, join(dir, "status"));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		unlinkSync(tmp);
	}
}

export function readStatus(root: string, id: string): JobStatus | null {
	return readJson(join(jobDir(root, id), "status"), Status);
}

/** Appends one line, redacted. */
export function appendLog(root: string, id: string, line: string): void {
	const dir = ensureDir(root, id);
	appendFileSync(join(dir, "log"), `${redact(line)}\n`, { mode: 0o600 });
}

/** The log file opened for append, for a child's stdout and stderr; the caller closes it. */
export function openLog(root: string, id: string): number {
	const dir = ensureDir(root, id);
	return openSync(join(dir, "log"), "a", 0o600);
}

export function closeQuietly(fd: number): void {
	try {
		closeSync(fd);
	} catch {
		// already closed
	}
}

export function readLog(root: string, id: string): string {
	return readText(join(jobDir(root, id), "log")) ?? "";
}

/** `pid` and, where /proc exists, the process start time, so a reused pid is not mistaken for the job. */
export function writePid(
	root: string,
	id: string,
	pid: number,
	startTime: string | null,
): void {
	writeAtomic(ensureDir(root, id), "pid", `${pid} ${startTime ?? ""}`.trim());
}

export function readPid(
	root: string,
	id: string,
): { pid: number; startTime: string | null } | null {
	const text = readText(join(jobDir(root, id), "pid"));
	if (text === null) return null;
	const [pid, startTime] = text.trim().split(" ");
	const n = Number(pid);
	return Number.isInteger(n) && n > 1
		? { pid: n, startTime: startTime ?? null }
		: null;
}

/** Removes a job's directory (log, params, status): the job is forgotten. The caller has checked that the job is final. */
export function removeJobDir(root: string, id: string): void {
	rmSync(jobDir(root, id), { recursive: true, force: true });
}

export function jobDirExists(root: string, id: string): boolean {
	return existsSync(jobDir(root, id));
}

const MAX_LOG_LINE = 4000;

/**
 * Lines `from` to `from + max` of a job's log (redacted when written). Only complete lines are returned while the job
 * runs: the last, unterminated one may still be growing; `includePartial` (the job is over) adds it. `total` is the
 * number of lines now, so a caller knows whether it has read them all.
 */
export function readLogLines(
	root: string,
	id: string,
	from: number,
	max: number,
	includePartial: boolean,
): { lines: string[]; next: number; total: number } {
	const text = readText(join(jobDir(root, id), "log")) ?? "";
	const parts = text.split("\n");
	const rest = parts.pop() ?? "";
	if (includePartial && rest !== "") parts.push(rest);
	const lines = parts
		.slice(from, from + max)
		.map((line) =>
			line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}...` : line,
		);
	return { lines, next: from + lines.length, total: parts.length };
}

// ---- The boxes a job works on (phase 2) ----
//
// A job process opens its own connections to the boxes its machines live on. The server writes what that takes (address, host key, key)
// into `boxes.json` of the job's folder, mode 0600, and the job reads and deletes it before it does anything else. Nothing of it is in
// `params.json`, the log, the progress or the result.

const BOXES_FILE = "boxes.json";

export function writeBoxCredentials(
	root: string,
	id: string,
	credentials: BoxCredentials,
): void {
	const dir = ensureDir(root, id);
	// `wx`: a file that is there is never overwritten, and the mode is 0600 from the first byte
	writeFileSync(join(dir, BOXES_FILE), JSON.stringify(credentials), {
		flag: "wx",
		mode: 0o600,
	});
}

/** Reads the credentials and deletes the file at once, whether or not they are valid. Nothing is returned when there is no file. */
export function takeBoxCredentials(root: string, id: string): BoxCredentials {
	const path = join(jobDir(root, id), BOXES_FILE);
	const text = readText(path);
	if (text === null) return [];
	rmSync(path, { force: true });
	try {
		const parsed = BoxCredentials.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : [];
	} catch {
		return [];
	}
}

/** Removes the file when the job never started to read it. */
export function dropBoxCredentials(root: string, id: string): void {
	rmSync(join(jobDir(root, id), BOXES_FILE), { force: true });
}

/** The folders of the ssh key of a job's connection (`sshTransport`) begin with this. */
const KEY_FOLDER = "neo-box-";
/** The folders of a restic run's env file, which holds the repository password (`resticRun`, `resticStream`). */
const RESTIC_ENV_FOLDER = "restic-";

/**
 * What the server hands to a job as a 0600 file of its folder (`jobs/hand-over.ts`): the job reads it once and deletes it. A cut in
 * between leaves it, so the sweep below knows every one of these names.
 */
export const RESTIC_PASSWORD_FILE = "restic.password";
export const FIRMWARE_KEY_FILE = "firmware.key";
/** The user of a new system, with the hash of a password (`machine.create`); a job's parameters say only that there is one. */
export const FIRST_USER_FILE = "first-user.json";
const HANDED_OVER = [
	RESTIC_PASSWORD_FILE,
	FIRMWARE_KEY_FILE,
	FIRST_USER_FILE,
].flatMap((name) => [name, `${name}.new`]);

/**
 * Removes whatever a job may have left of a secret in its folder: a file it was handed that nobody read (the server died before the
 * runner started), and the key folders and restic's env files of a process that was killed. Only for a job whose process is over.
 */
export function sweepJobSecrets(root: string, id: string): void {
	const dir = jobDir(root, id);
	dropBoxCredentials(root, id);
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names)
		if (
			name.startsWith(KEY_FOLDER) ||
			name.startsWith(RESTIC_ENV_FOLDER) ||
			HANDED_OVER.includes(name)
		)
			rmSync(join(dir, name), { recursive: true, force: true });
}

/** A job folder that something wrote to within this long may belong to a job that is still working. */
export const RECENT_JOB_FOLDER_MS = 10 * 60_000;

/**
 * Whether anything in a job's folder was written within `ms`. A folder whose row is missing (a database restored while the job ran)
 * and that was written to a moment ago is a job that is still working: its key and its list are not touched.
 */
export function touchedRecently(
	root: string,
	id: string,
	now: number,
	ms: number = RECENT_JOB_FOLDER_MS,
): boolean {
	const dir = jobDir(root, id);
	try {
		const times = [statSync(dir).mtimeMs];
		for (const name of readdirSync(dir))
			times.push(statSync(join(dir, name)).mtimeMs);
		return times.some((t) => now - t < ms);
	} catch {
		return false;
	}
}

/** The folder a job's connections keep their key in: the unit's own runtime directory (memory, removed with the unit whatever ends it), else the job's folder. */
export function jobKeyDir(
	root: string,
	id: string,
	env: Record<string, string | undefined> = process.env,
): string {
	const runtime = env.RUNTIME_DIRECTORY?.split(":")[0];
	return runtime?.startsWith("/") ? runtime : jobDir(root, id);
}
