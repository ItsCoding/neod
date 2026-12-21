import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver, RunOnceSpec } from "@neo/host";
import { itemTag, NeoError, type RetentionPolicy } from "@neo/shared";

// restic for Docker backups (4.4). restic runs in a root container started through the Docker CLI (`runOnce`), with no
// network, the repository (a folder on a NAS share) and a cache folder mounted, and the data it reads mounted read-only.
// The repository password goes into a 0600 env file in a private directory that is removed afterwards: it is never on
// an argument list, never in the job's parameters and never in the log.

/** The label that says which neo process made a restic container (see `sweepResticContainers`). */
export const SERVER_LABEL = "dev.neo.server";
/**
 * The job a restic container works for: a job outlives a restart of neo, so the sweep asks whether it still runs. A container of neo itself (no
 * job: repository check, init, forget, snapshots) names this start of neo as its "job" (`server-<id>`), so every container of this release carries
 * the label, and one without it belongs to an earlier release.
 */
export const JOB_LABEL = "dev.neo.job";
export const SERVER_JOB_PREFIX = "server-";
export const RESTIC_LABELS = {
	"dev.neo.backup": "1",
	[SERVER_LABEL]: randomBytes(6).toString("hex"),
} as const;
/** The labels of a restic container, with the job it belongs to (neo's own start when it belongs to none). */
export const resticLabels = (jobId?: string): Record<string, string> => ({
	...RESTIC_LABELS,
	[JOB_LABEL]: jobId || `${SERVER_JOB_PREFIX}${RESTIC_LABELS[SERVER_LABEL]}`,
});
/** A password neo made (32 random bytes, base64url). Anything else is refused before it reaches a file. */
const PASSWORD = /^[A-Za-z0-9_-]{32,128}$/;
const LINE_MAX = 2000;
/** The cut of a line for `onFullLine`: a path of 4096 characters, in JSON with its escapes, fits. */
const FULL_LINE_MAX = 32_768;
/** How long a command waits for restic's repository lock (`--retry-lock`, restic 0.16 and later) before it fails. */
export const RETRY_LOCK: Record<string, string | undefined> = {
	backup: "5m",
	forget: "30m",
	prune: "30m",
};
const KEEP_LINES = 20_000;
/** The `restic unlock` before a forget or prune is bounded on its own, so that a stuck one does not eat the lock wait of the command. */
const UNLOCK_MS = 30_000;
/** The commands that need restic's exclusive lock: each one is preceded by a `restic unlock` (stale locks only). */
const UNLOCK_FIRST = new Set(["forget", "prune"]);

/**
 * Every restic container has a name, so that an aborted or timed out run can have its container removed (`docker run`'s
 * client dies, the container does not).
 */
const containerName = (): string =>
	`neo-restic-${randomBytes(6).toString("hex")}`;

export interface ResticSetup {
	docker: Pick<DockerDriver, "runOnce">;
	/** `repo@sha256:<digest>`, from `NEO_RESTIC_IMAGE`. */
	image: string;
	/** The repository folder on the host: `/mnt/neo/<share>/<folder>`. */
	repoDir: string;
	/** A host folder restic keeps its cache in (created on first use). */
	cacheDir: string;
	/** A private host folder for the env file (a job's directory). */
	scratchDir: string;
	password: string;
	/** The job that runs this (its id goes on every container as `dev.neo.job`). */
	jobId?: string;
}

export interface ResticRunOptions {
	/** Extra mounts (the data to back up, read-only; the restore targets, read-write). */
	mounts?: RunOnceSpec["mounts"];
	/** The repository is only read (`snapshots`, `check`, `restore`). */
	readOnlyRepo?: boolean;
	/** Adds `--json` (the machine readable form of the commands that have one). */
	json?: boolean;
	onLine?: (line: string) => void;
	/**
	 * Every line of the output, whole (cut only at `FULL_LINE_MAX`), however many there are: `lines` keeps the first
	 * `KEEP_LINES`, cut at `LINE_MAX`. For a reader that must see the end of a long output (a summary) or a long path.
	 */
	onFullLine?: (line: string) => void;
	signal?: AbortSignal;
	/**
	 * The output is the data (`restic dump` of a small file): its lines are kept whole, not cut at LINE_MAX, in `text` up to
	 * `maxBytes`; `truncated` says when the rest was dropped.
	 */
	raw?: { maxBytes: number };
	/** Replaces the default `--retry-lock` of the command (a caller that gives up sooner must wait less than it gives up after). */
	retryLock?: string;
	/** How long the `restic unlock` before a forget or prune may take (default 30 s) before it is given up; the command still runs. */
	unlockMs?: number;
}

export interface ResticResult {
	code: number;
	lines: string[];
	/** With `raw`: every line of the output, whole, newline-terminated. */
	text?: string;
	truncated?: boolean;
}

/** Marks the container that makes the repository's folder (the mock restic does that part itself). */
export const MKDIR_LABEL = "dev.neo.backup.mkdir";

/**
 * Makes `folder` (and its parents, mode 0700) below the share's root, from a container.
 * neo.service has its own mount namespace: a share that was already mounted when neo started is read-only there, so
 * neo must not write to a share itself. The Docker daemon runs in the host's namespace and sees the mount as it is now.
 * The container runs as neo's own user, so the folders belong to neo, as when neo made them.
 */
export async function resticMakeFolder(
	setup: Pick<ResticSetup, "docker" | "image" | "jobId">,
	shareRoot: string,
	folder: string,
	signal?: AbortSignal,
): Promise<{ code: number; lines: string[] }> {
	const lines: string[] = [];
	const { code } = await setup.docker.runOnce({
		image: setup.image,
		entrypoint: "sh",
		args: ["-c", 'umask 077 && mkdir -p -- "$1"', "sh", `/share/${folder}`],
		mounts: [
			{ source: shareRoot, target: "/share", readOnly: false, type: "bind" },
		],
		user: `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
		network: "none",
		labels: { ...resticLabels(setup.jobId), [MKDIR_LABEL]: "1" },
		name: containerName(),
		onLine: (line) => {
			if (lines.length < 20) lines.push(line.slice(0, LINE_MAX));
		},
		...(signal ? { signal } : {}),
	});
	return { code, lines };
}

/** Runs `restic <args>` against the repository. Never throws for restic's own failure: look at `code`. */
export async function resticRun(
	setup: ResticSetup,
	args: string[],
	options: ResticRunOptions = {},
): Promise<ResticResult> {
	if (!PASSWORD.test(setup.password))
		throw new NeoError("INTERNAL", "the repository password has a wrong form");
	await mkdir(setup.cacheDir, { recursive: true, mode: 0o700 });
	const dir = await mkdtemp(join(setup.scratchDir, "restic-"));
	const envFile = join(dir, "restic.env");
	const lines: string[] = [];
	let rawText = "";
	let rawBytes = 0;
	let truncated = false;
	try {
		await chmod(dir, 0o700);
		await writeFile(envFile, `RESTIC_PASSWORD=${setup.password}\n`, {
			mode: 0o600,
		});
		await chmod(envFile, 0o600);
		const base = {
			image: setup.image,
			mounts: [
				{
					source: setup.repoDir,
					target: "/repo",
					readOnly: options.readOnlyRepo ?? false,
					type: "bind" as const,
				},
				{
					source: setup.cacheDir,
					target: "/cache",
					readOnly: false,
					type: "bind" as const,
				},
				...(options.mounts ?? []),
			],
			envFile,
			network: "none" as const,
			labels: resticLabels(setup.jobId),
			...(options.signal ? { signal: options.signal } : {}),
		};
		// A restic that was killed (`docker rm -f` after an abort, a power loss) leaves its lock, and restic never drops a stale
		// lock by itself: forget and prune would wait for it and fail. `unlock` without `--remove-all` removes only stale locks
		// (older than 30 minutes, or of a dead process on the same host), never the live lock of a running backup.
		if (!options.readOnlyRepo && UNLOCK_FIRST.has(args[0] ?? "")) {
			const own = AbortSignal.timeout(options.unlockMs ?? UNLOCK_MS);
			try {
				await setup.docker.runOnce({
					...base,
					args: ["--repo", "/repo", "--cache-dir", "/cache", "unlock"],
					name: containerName(),
					onLine: () => {},
					signal: options.signal ? AbortSignal.any([options.signal, own]) : own,
				});
			} catch (error) {
				// only its own bound is forgiven (the command then waits for the lock or fails with restic's words); the caller's abort is not
				if (options.signal?.aborted || !own.aborted) throw error;
			}
		}
		const spec: RunOnceSpec = {
			...base,
			args: [
				"--repo",
				"/repo",
				"--cache-dir",
				"/cache",
				...(options.json ? ["--json"] : []),
				// restic takes a lock even to read; on a read-only mount that fails and restic retries for ever
				...(options.readOnlyRepo ? ["--no-lock"] : []),
				// A backup holds the shared lock for hours, forget and prune need the exclusive one: wait for each other, do not fail
				...(options.readOnlyRepo || !RETRY_LOCK[args[0] ?? ""]
					? []
					: [
							"--retry-lock",
							options.retryLock ?? (RETRY_LOCK[args[0] ?? ""] as string),
						]),
				...args,
			],
			name: containerName(),
			onLine: (line) => {
				options.onFullLine?.(line.slice(0, FULL_LINE_MAX));
				const text = line.slice(0, LINE_MAX);
				if (lines.length < KEEP_LINES) lines.push(text);
				if (options.raw && !truncated) {
					if (rawBytes + Buffer.byteLength(line) + 1 > options.raw.maxBytes)
						truncated = true;
					else {
						rawText += `${line}\n`;
						rawBytes += Buffer.byteLength(line) + 1;
					}
				}
				options.onLine?.(text);
			},
		};
		const { code } = await setup.docker.runOnce(spec);
		return options.raw
			? { code, lines, text: rawText, truncated }
			: { code, lines };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export interface Snapshot {
	/** The full id. */
	id: string;
	time: number;
	tags: string[];
	paths: string[];
	/** The `--exclude` patterns the backup was made with (restic keeps them in the snapshot). */
	excludes?: string[];
	/** From the snapshot's summary (restic 0.17 and later): the size of what it covers and the data it added. */
	bytes?: number;
	addedBytes?: number;
}

/** The most a list of snapshots may take (restic prints it as one line, about 800 characters a snapshot). */
export const SNAPSHOT_LIST_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A list of snapshots that could not be had: restic failed (`reason: "restic"`, the message is restic's own complaint) or its
 * output was cut or is no list (`reason: "unreadable"`). Never read it as "there are no snapshots".
 */
export class SnapshotListError extends NeoError {
	constructor(
		readonly reason: "restic" | "unreadable",
		message: string,
	) {
		super("UNAVAILABLE", message);
	}
}

/**
 * The snapshots of the whole output of `restic snapshots --json` (one JSON array, `null` for none). Throws when the output
 * holds no such line or it does not parse as a list of snapshots: an unreadable list is not an empty one.
 */
export function parseSnapshotList(text: string): Snapshot[] {
	const line = text
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.startsWith("[") || l === "null");
	if (line === undefined)
		throw new SnapshotListError(
			"unreadable",
			"restic did not print a list of backups",
		);
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw new SnapshotListError(
			"unreadable",
			"the list of backups from restic could not be read",
		);
	}
	if (parsed === null) return [];
	if (!Array.isArray(parsed))
		throw new SnapshotListError(
			"unreadable",
			"restic did not print a list of backups",
		);
	const out: Snapshot[] = [];
	for (const item of parsed as Record<string, unknown>[]) {
		const time = Date.parse(String(item?.time ?? ""));
		if (typeof item?.id !== "string" || Number.isNaN(time))
			throw new SnapshotListError(
				"unreadable",
				"the list of backups from restic holds an entry that could not be read",
			);
		const summary = (item.summary ?? {}) as Record<string, unknown>;
		const count = (v: unknown): number | undefined =>
			typeof v === "number" && v >= 0 ? Math.round(v) : undefined;
		const bytes = count(summary.total_bytes_processed);
		const addedBytes = count(summary.data_added);
		out.push({
			id: item.id,
			time,
			tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
			paths: Array.isArray(item.paths) ? item.paths.map(String) : [],
			excludes: Array.isArray(item.excludes) ? item.excludes.map(String) : [],
			...(bytes !== undefined ? { bytes } : {}),
			...(addedBytes !== undefined ? { addedBytes } : {}),
		});
	}
	return out;
}

/**
 * Runs `restic snapshots <args>` (read-only, `--json`) and returns the snapshots, read from the whole output (not from the
 * lines `resticRun` keeps, which are cut at 2000 characters: restic prints the list as one line). Throws a `SnapshotListError`
 * when restic fails (its own words), when the output was cut or when it is not a list. An empty list is only what restic says
 * is empty.
 */
export async function resticSnapshots(
	setup: ResticSetup,
	args: string[],
	options: Pick<ResticRunOptions, "signal"> = {},
): Promise<Snapshot[]> {
	const out = await resticRun(setup, ["snapshots", ...args], {
		readOnlyRepo: true,
		json: true,
		raw: { maxBytes: SNAPSHOT_LIST_MAX_BYTES },
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (out.code !== 0)
		throw new SnapshotListError("restic", resticFailure(out.lines, out.code));
	if (out.truncated)
		throw new SnapshotListError(
			"unreadable",
			"the list of backups from restic is too long to read",
		);
	return parseSnapshotList(out.text ?? "");
}

/** What a job says when the snapshot it was asked to work on is not in the repository (restic does not know the id). */
export const SNAPSHOT_NOT_THERE =
	"the backup to restore from is not in the repository";

/**
 * The one snapshot `id` for a job that restores or verifies it. restic failing or not finding the id says `SNAPSHOT_NOT_THERE`;
 * a list that cannot be read throws its own error (the snapshot may well be there).
 */
export async function resticSnapshot(
	setup: ResticSetup,
	id: string,
	options: Pick<ResticRunOptions, "signal"> = {},
): Promise<Snapshot> {
	let list: Snapshot[];
	try {
		list = await resticSnapshots(setup, [id], options);
	} catch (error) {
		if (error instanceof SnapshotListError && error.reason === "restic")
			throw new Error(SNAPSHOT_NOT_THERE);
		throw error;
	}
	const snap = list[0];
	if (!snap) throw new Error(SNAPSHOT_NOT_THERE);
	return snap;
}

export interface BackupSummary {
	snapshotId: string | null;
	bytesAdded: number | null;
}

/** The `summary` message of `restic backup --json`. */
export function parseSummary(lines: string[]): BackupSummary {
	for (const line of [...lines].reverse()) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		try {
			const j = JSON.parse(text) as Record<string, unknown>;
			if (j.message_type !== "summary") continue;
			return {
				snapshotId: typeof j.snapshot_id === "string" ? j.snapshot_id : null,
				bytesAdded:
					typeof j.data_added === "number" && j.data_added >= 0
						? Math.round(j.data_added)
						: null,
			};
		} catch {}
	}
	return { snapshotId: null, bytesAdded: null };
}

/** The message of a `{"message_type":"error","error":{"message":"…` line that is cut off after the message; "" when there is none. */
function cutErrorMessage(text: string): string {
	const found =
		/^\{"message_type":"error","error":\{"message":("(?:[^"\\]|\\.)*")/.exec(
			text,
		);
	if (!found) return "";
	try {
		return String(JSON.parse(found[1] as string));
	} catch {
		return "";
	}
}

/** The sentence for a failed restic run: restic's own last complaint, in the words an owner can act on. */
export function resticFailure(lines: string[], code: number): string {
	for (const line of [...lines].reverse()) {
		const text = line.trim();
		let message = "";
		if (text.startsWith("{")) {
			try {
				const j = JSON.parse(text) as {
					message_type?: string;
					error?: { message?: string };
					message?: string;
				};
				if (j.message_type === "error")
					message = String(j.error?.message ?? j.message ?? "");
			} catch {
				// a line that was cut (an error about a path of 1500 characters is longer than what is kept): restic prints the
				// message first, so the start of the line still holds it whole
				message = cutErrorMessage(text);
			}
		} else if (/^(Fatal|Error|error)\b/.test(text)) message = text;
		if (message === "") continue;
		if (/wrong password|no key found/i.test(message))
			return "The repository password does not open this repository";
		if (
			/does not exist|unable to open config file|is there a repository/i.test(
				message,
			)
		)
			return "There is no restic repository in the backup folder";
		return message.slice(0, 300);
	}
	return `restic stopped with code ${code}`;
}

/** The tag every snapshot of a stack carries. */
export const stackTag = (stack: string): string => `stack:${stack}`;

/**
 * The arguments of `restic forget` for one item's retention: its snapshots are found by the item's tag and kept as one series
 * (`--group-by ''`), so a changed list of paths or another host name does not split it into series that each keep their own.
 * The newest snapshot is always kept, whatever the policy says. (Days count in restic's own zone, UTC.)
 */
export function itemForgetArgs(
	itemId: string,
	policy: RetentionPolicy,
): string[] {
	return [
		"forget",
		"--tag",
		itemTag(itemId),
		"--group-by",
		"",
		"--keep-last",
		"1",
		...(policy.daily > 0 ? ["--keep-daily", String(policy.daily)] : []),
		...(policy.weekly > 0 ? ["--keep-weekly", String(policy.weekly)] : []),
		...(policy.monthly > 0 ? ["--keep-monthly", String(policy.monthly)] : []),
	];
}
