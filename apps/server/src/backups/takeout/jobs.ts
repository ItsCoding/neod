import { chown, mkdir, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	emptyTakeoutCounts,
	type ICloudImmich,
	icloudReserve,
	NeoError,
	NormalisedAbsolutePath,
	type RefusalReason,
	TAKEOUT_ERROR_TEXT,
	TAKEOUT_ITEM_ID,
	type TakeoutErrorCode,
	TakeoutLocation,
	TakeoutSurvey,
} from "@neo/shared";
import { z } from "zod";
import { defineJob, type JobContext } from "../../jobs/service.js";
import { JobStore } from "../../jobs/store.js";
import type { SecretStore } from "../../secrets/store.js";
import { envJobDeps } from "../../stacks/job-deps.js";
import { ICloudAccount } from "../icloud/account.js";
import {
	accountDigest,
	destinationPath,
	DEFAULT_ROOTS as ICLOUD_ROOTS,
	icloudFolders,
	rootOf as icloudRootOf,
} from "../icloud/paths.js";
import { cleanLine, containerLog, stepCursor } from "../icloud/run-state.js";
import { hostZone } from "../time.js";
import {
	AuditRunResult,
	ImportResult,
	parseEvent,
	type WorkerEvent,
} from "./events.js";
import { ensureTakeoutImage } from "./image.js";
import { IndexRefused, openIndex } from "./index-reader.js";
import { createLive, type Live, refusalLine, Tracker } from "./live.js";
import {
	archiveDisk,
	checkArchive,
	checkSource,
	DEFAULT_ROOTS,
	makeFolder,
	overlapRefused,
	recheck,
	type TakeoutDeps,
	TakeoutError,
} from "./paths.js";
import {
	indexDir,
	indexFile,
	parseJson,
	readCapped,
	saveSurvey,
	surveyCounts,
} from "./result-file.js";
import { TakeoutStore } from "./store.js";
import { sharedGroupOf, shareTree, WhoParams, whoOf } from "./who.js";

// The jobs of the Google Photos import. The copy itself is a confined container of the worker image: it gets the Takeout
// read-only, the copy, the index folder and a work folder of its own, and no network. The job follows what it says (JSON lines,
// each capped, parsed with a schema) and reads its result file; it never parses archive bytes and never writes into the
// owner's Takeout folder.

export interface TakeoutJobDeps {
	store: TakeoutStore;
	paths: TakeoutDeps;
	clock: () => number;
	/** `<uid>:<gid>` of neo: the worker writes the copy and the index as neo. */
	user: string;
	/** `/var/lib/neo/takeout`: the index and the survey the panel reads. */
	stateDir: string;
	/**
	 * Every folder of the iCloud archive (the legacy one, or the folders for Drive and for Photos on a share): the Takeout and the
	 * copy must not overlap any of them. Empty when iCloud is not connected.
	 */
	icloudFolders: () => string[];
	/** The iCloud archive the audit reads (its folder and the account's digest); null when iCloud is not connected. */
	icloudArchive?: () => IcloudArchive | null;
	/**
	 * Whether iCloud is being copied now, when its last run ended, and whether that last photo run did not end well (a run that
	 * stopped leaves `library.json` of the run before: the report would list photos that are in iCloud as only in Google). The audit
	 * and the repair say "being copied" for all three.
	 */
	icloudCopy?: () => {
		running: boolean;
		lastRunAt: number | null;
		unfinished?: boolean;
	};
	/**
	 * The Immich the repair talks to and its key (D14): the iCloud item's connection when it has one, else the one made in the
	 * Repair tab (`source`); null when there is none.
	 */
	immich?: () => ImmichConnection | null;
	/** The host's time zone (an IANA name): dates without an offset are read in it. */
	zone?: () => string;
	/** The worker's build folder; the shipped one by default. */
	context?: string;
	/** The mock host's worker writes no index: there is none to check. */
	mock?: boolean;
	/** What neo's own disk keeps free while the index grows (default 1 GiB, spec 6.1). */
	stateReserveBytes?: number;
}

export interface ImmichConnection {
	chosen: ICloudImmich;
	/** Null: the stored key cannot be read. */
	key: string | null;
	/** Absent: the iCloud item's. */
	source?: "icloud" | "takeout";
}

export interface IcloudArchive {
	path: string;
	/** The share's mount or the local root the archive lies in (a repair unit may write there); `path` when not given. */
	root?: string;
	/** `accountDigest` of the account's address: what the archive's marker holds. */
	digest: string;
}

export const STATE_RESERVE_BYTES = 2 ** 30;

export const userOfProcess = () =>
	`${process.getuid?.() ?? 65534}:${process.getgid?.() ?? 65534}`;

export const DEFAULT_STATE_DIR = "/var/lib/neo/takeout";

export function envTakeoutJobDeps(): TakeoutJobDeps {
	const env = envJobDeps();
	const account = new ICloudAccount(env.db, env.secrets, env.clock);
	return {
		store: new TakeoutStore(env.db, env.clock),
		paths: { roots: DEFAULT_ROOTS },
		clock: env.clock,
		user: userOfProcess(),
		stateDir: process.env.NEO_TAKEOUT_STATE ?? DEFAULT_STATE_DIR,
		icloudFolders: () => icloudFolders(ICLOUD_ROOTS, account.settings()),
		icloudArchive: () => icloudArchiveOf(account),
		icloudCopy: () => icloudCopyOf(account, new JobStore(env.db)),
		immich: () => {
			const store = new TakeoutStore(env.db, env.clock);
			return immichOf(account, store, env.secrets);
		},
	};
}

/** The vault secret of the Immich key made in the Repair tab (D14): only used when the iCloud item has no Immich. */
export const TAKEOUT_IMMICH_KEY = "takeout/immich-key";

/**
 * The Immich the repair talks to (D14): the iCloud item's connection and key when it has one, else the connection made in the
 * Repair tab and its own key. Null when there is neither.
 */
export function immichOf(
	account: ICloudAccount,
	store?: TakeoutStore,
	secrets?: Pick<SecretStore, "get">,
): ImmichConnection | null {
	const chosen = account.settings()?.immich ?? null;
	if (chosen) return { chosen, key: account.immichKey(), source: "icloud" };
	const own = store?.settings()?.immich ?? null;
	if (!own || !secrets) return null;
	let key: string | null = null;
	try {
		key = secrets.get(TAKEOUT_IMMICH_KEY)?.reveal() ?? null;
	} catch {
		key = null;
	}
	return { chosen: own, key, source: "takeout" };
}

/**
 * The iCloud item's archive folder and account digest, or null when iCloud is not connected. Only an account that keeps everything
 * in one folder has one: for an account with a folder for Drive and one for Photos, Takeout follows the same rules (M6) and
 * until then sees no iCloud archive.
 */
export function icloudArchiveOf(account: ICloudAccount): IcloudArchive | null {
	const settings = account.settings();
	return settings?.legacy
		? {
				path: destinationPath(ICLOUD_ROOTS, settings.legacy),
				root: icloudRootOf(ICLOUD_ROOTS, settings.legacy),
				digest: accountDigest(settings.email),
			}
		: null;
}

/**
 * The iCloud jobs that write the archive: a sync, a test run (which copies a few files) and a move of its folders (a repair would
 * write into a folder that is being copied, switched or set aside).
 */
export const ICLOUD_COPY_KINDS = [
	"icloud.sync",
	"icloud.test",
	"icloud.move",
] as const;

/**
 * What a job unit knows of iCloud's copying: whether a copy job is queued or running (the jobs table is shared with the server,
 * so the unit sees it) and when the last run ended.
 */
export function icloudCopyOf(account: ICloudAccount, jobs?: JobStore) {
	// the newest photo run that is over (the list is newest first): anything but a success leaves the library file of an older run
	const last = jobs?.newestFinal("icloud.sync") ?? null;
	return {
		unfinished: last !== null && last.state !== "succeeded",
		running:
			jobs !== undefined &&
			ICLOUD_COPY_KINDS.some(
				(kind) => jobs.list({ active: true, kind }).length > 0,
			),
		lastRunAt: account.state().lastRun?.at ?? null,
	};
}

export const TAKEOUT_LABEL = "dev.neo.takeout";

/** What the owner is told when the worker's image is not in Docker (a failed build says so too). */
export const WORKER_IMAGE_MISSING =
	"The Google Photos import worker image is missing; install again or run the installer (stage 72).";

/** An import is a long job: a first one of hundreds of GB takes days, and the next run goes on where this one was. */
export const MAX_RUN_MS = 48 * 3_600_000;
/** A stop lets the worker commit what it has and end. */
export const STOP_SECONDS = 150;
/** What the container itself is given to end once the stop has reached it (the job unit's time less the client's 15 s and the removal). */
const WORKER_GRACE_SECONDS = 120;

/** The step of the job each worker stage belongs to. */
const IMPORT_STAGES: Record<string, number> = {
	parts: 2,
	unpack: 3,
	pairing: 4,
	media: 5,
	icloud: 6,
	audit: 7,
	finish: 8,
};
const SURVEY_STAGES: Record<string, number> = { survey: 2 };
const AUDIT_STAGES: Record<string, number> = { icloud: 2, audit: 3 };

const Path = NormalisedAbsolutePath;

export const TakeoutFolderParams = z.strictObject({
	...TakeoutLocation.shape,
	/** The share's mount or `/srv/takeout`: the one place the unit may write. */
	root: Path,
});

export const TakeoutSurveyParams = z.strictObject({
	source: Path,
	...WhoParams,
});

export const TakeoutImportParams = z.strictObject({
	source: Path,
	archive: Path,
	/** The share's mount or `/srv/takeout` the copy lies in; null for a copy in the home folder (the unit writes nothing there). */
	root: Path.nullable(),
	/** What the copy's disk keeps free (the server looked at the disk of a copy in the home folder; the job cannot). */
	reserveBytes: z.number().int().nonnegative().optional(),
	...WhoParams,
});

/** What a failure says to the owner: the text of its code; for a worker that did not start, the reason too. */
export const textOf = (code: TakeoutErrorCode, detail?: string): string =>
	code === "worker_start" && detail
		? `${TAKEOUT_ERROR_TEXT.worker_start.replace(/\.$/, "")}: ${detail}`
		: TAKEOUT_ERROR_TEXT[code];

/** The sentences the worker says in `log` events (`apps/server/takeout/worker.py`); none of them holds a name. */
const KNOWN_LOGS = ["The portable copy of the index could not be written"];
/** `A part could not be read: <Type> at <file>.py:<line>`: the kind of failure and its place in neo's code, never a message. */
const PART_LOG =
	/^A part could not be read: [A-Za-z_]\w*( at [\w.-]+\.py:\d+)?$/;
const knownLog = (message: string) =>
	KNOWN_LOGS.some((known) => message.startsWith(known)) ||
	PART_LOG.test(message);

export interface Problem {
	code: TakeoutErrorCode;
	detail: string;
}

export interface WorkerRun {
	live: Live;
	mode:
		| "survey"
		| "import"
		| "audit"
		| "plan"
		| "apply"
		| "undo"
		| "close"
		| "duplicates";
	input: Record<string, unknown>;
	/** The Takeout folder (read-only); an audit reads the index only. */
	source?: string;
	archive?: string;
	/** The iCloud archive's folder. */
	icloud?: string;
	/** Mounted read-only unless this is false (a repair writes its sidecars). */
	icloudReadOnly?: boolean;
	/** The Immich step: the container is on a network (`join`: the Immich network; null: Docker's bridge) and holds no archive. */
	network?: { join: string | null };
	/** Mounted read-only (the audit changes nothing in the copy). */
	archiveReadOnly?: boolean;
	stages: Record<string, number>;
	/** Called with the name of each stage the worker enters. */
	onStage?: (name: string) => void;
	steps: ReturnType<typeof stepCursor>;
	name: string;
	signal: AbortSignal;
}

export interface WorkerResult {
	exit: number;
	error: Problem | null;
	done: boolean;
	refused: Partial<Record<RefusalReason, number>>;
	/** The parsed result file's content, when the run ended well. */
	result: unknown;
}

export const jobDirOf = (ctx: { dir?: string }): string => {
	if (!ctx.dir) throw new Error("This job has no folder of its own");
	return ctx.dir;
};

/** Docker could not make the container (the image is gone, the daemon is down): said as what it is. */
const startFailure = (error: unknown, clean: (text: string) => string) =>
	error instanceof NeoError &&
	error.code === "NOT_FOUND" &&
	/image/i.test(error.message)
		? WORKER_IMAGE_MISSING
		: clean(error instanceof Error ? error.message : String(error));

/** Runs the worker once and collects what it said. Its work folder is gone afterwards. */
export async function runWorker(
	ctx: JobContext<unknown>,
	deps: TakeoutJobDeps,
	image: string,
	run: WorkerRun,
): Promise<WorkerResult> {
	const work = join(jobDirOf(ctx), "work");
	await rm(work, { recursive: true, force: true });
	await mkdir(work, { recursive: true, mode: 0o700 });
	await mkdir(deps.stateDir, { recursive: true, mode: 0o700 });
	// the worker gets the index's folder, not the state directory: what neo keeps next to it is out of its reach
	await mkdir(indexDir(deps.stateDir), { recursive: true, mode: 0o700 });
	// A worker that is the login user (the copy is theirs) shares the work folder and the index with neo through the group
	// `neo-stacks`: both stay neo's and nobody else can enter them. Never root (`whoOf` refuses 0).
	const who = whoOf(ctx.params);
	const gid = who?.groupAdd[0];
	if (gid !== undefined) await shareTree(work, gid);
	// The index outlives a run: once the login user shared it, a later run as neo (the move was undone) must still write what they
	// made, so it joins the same group. Nothing is shared for a neo index that the login user never touched.
	const shared = gid ?? (await sharedGroupOf(indexDir(deps.stateDir)));
	if (shared !== undefined) await shareTree(indexDir(deps.stateDir), shared);
	const groupAdd = who
		? who.groupAdd
		: shared !== undefined
			? [shared]
			: undefined;
	const reserve = deps.stateReserveBytes ?? STATE_RESERVE_BYTES;
	const disk = await statfs(deps.stateDir);
	// closing a repair changes one row of the index: it is how an owner gets out of a repair that cannot be taken back, so it does
	// not wait for room that the index would need to grow
	if (run.mode !== "close" && disk.bavail * disk.bsize < reserve)
		throw new TakeoutError(
			"storage_full",
			`${TAKEOUT_ERROR_TEXT.storage_full} neod's own disk has ${((disk.bavail * disk.bsize) / 1e9).toFixed(1)} GB free and the index needs ${(reserve / 1e9).toFixed(1)} GB kept free.`,
		);
	run.input.stateReserveBytes = reserve;
	// the worker makes what it writes in the index group-writable, so that neo (and a later run as neo) can go on with it
	if (shared !== undefined) run.input.sharedState = true;
	const inputFile = join(work, "input.json");
	await writeFile(inputFile, JSON.stringify(run.input), {
		mode: gid !== undefined ? 0o660 : 0o600,
	});
	if (gid !== undefined) await chown(inputFile, -1, gid);

	const result: WorkerResult = {
		exit: 1,
		error: null,
		done: false,
		refused: {},
		result: null,
	};
	const { live } = run;
	let logged = 0;
	let unshown = 0;
	// What the container says goes to the job log in its order with the job's own entries (see `containerLog`).
	const container = containerLog((line) => ctx.log(line));
	const say = (text: string) => {
		const clean = live.tracker.clean(text, 300);
		if (clean) container.say(clean);
	};
	const note = (text: string) => container.entry(text);

	const on = (event: WorkerEvent) => {
		// Free text is the one way a name could get into the log (the log is read by API tokens and the Assistant): only the
		// worker's own fixed sentences are shown, anything else is counted.
		if (event.event === "log" && !knownLog(event.message)) {
			unshown += 1;
			return;
		}
		live.tracker.event(event);
		if (
			event.event === "stage" ||
			event.event === "error" ||
			event.event === "done"
		)
			live.touch(true);
		else if (
			event.event === "progress" ||
			event.event === "log" ||
			event.event === "refused"
		)
			live.touch();
		switch (event.event) {
			case "stage": {
				const step = run.stages[event.name];
				if (step !== undefined) run.steps.next(step);
				run.onStage?.(event.name);
				note(live.tracker.clean(event.name, 40));
				break;
			}
			case "refused":
				result.refused[event.reason] = (result.refused[event.reason] ?? 0) + 1;
				// reasons and counts only: the entry's name is the owner's, and API tokens and the Assistant read this log
				if (++logged <= 100) note(refusalLine(event.reason));
				break;
			case "warning":
				note(
					`Warning: ${live.tracker.clean(event.code.replaceAll("_", " "), 40)}${event.count !== undefined ? ` (${event.count})` : ""}`,
				);
				break;
			case "count":
				note(`${live.tracker.clean(event.name, 40)}: ${event.value}`);
				break;
			case "archive":
				// recorded at once: a run that stops after the marker was made must find its own copy next time
				deps.store.setArchiveId(event.id);
				break;
			case "log":
				say(event.message);
				break;
			case "done":
				result.done = true;
				break;
			case "error":
				result.error = {
					code: event.code,
					detail: live.tracker.clean(event.detail, 300),
				};
				container.entry(
					`${TAKEOUT_ERROR_TEXT[event.code]} ${result.error.detail}`.trim(),
					true,
				);
				break;
			default:
				break;
		}
	};

	try {
		live.touch(true);
		const mounts = [
			{ type: "bind" as const, source: work, target: "/job", readOnly: false },
			{
				type: "bind" as const,
				source: indexDir(deps.stateDir),
				target: "/state",
				readOnly: false,
			},
		];
		// the owner's Takeout: read-only whatever the code does (and the worker checks the flag again)
		if (run.source)
			mounts.push({
				type: "bind",
				source: run.source,
				target: "/source",
				readOnly: true,
			});
		if (run.archive)
			mounts.push({
				type: "bind",
				source: run.archive,
				target: "/archive",
				readOnly: run.archiveReadOnly === true,
			});
		// the iCloud archive: another job writes it; this one only reads, and the worker checks the flag again
		if (run.icloud)
			mounts.push({
				type: "bind",
				source: run.icloud,
				target: "/icloud",
				readOnly: run.icloudReadOnly !== false,
			});
		let heard = false;
		try {
			const out = await ctx.host.docker.runOnce({
				image,
				args: [],
				mounts,
				user: who ? who.user : deps.user,
				...(groupAdd ? { groupAdd: groupAdd.map(String) } : {}),
				network: run.network ? "bridge" : "none",
				...(run.network?.join ? { joinNetwork: run.network.join } : {}),
				confined: { memoryMiB: 1536, pids: 256, cpus: 2 },
				labels: { [TAKEOUT_LABEL]: "1", "dev.neo.job": ctx.id },
				name: run.name,
				stopGraceSec: WORKER_GRACE_SECONDS,
				signal: run.signal,
				onLine: (line) => {
					const event = parseEvent(line);
					if (event) {
						heard = true;
						on(event);
					} else if (line.trim()) {
						// a traceback or a library's warning can hold a name from the owner's folder: counted, not logged
						unshown += 1;
					}
				},
			});
			result.exit = out.code;
		} catch (error) {
			// Docker failing to make the container is neither the owner's folder's nor the worker's answer. A stop, or an error
			// after the worker spoke (a timeout), is not that.
			if (heard || ctx.signal.aborted || run.signal.aborted) throw error;
			result.error = {
				code: "worker_start",
				detail: startFailure(error, (t) => live.tracker.clean(t, 300)),
			};
			container.entry(textOf("worker_start", result.error.detail), true);
		}
		if (result.exit === 0 && result.done)
			result.result = parseJson(await readCapped(join(work, "result.json")));
	} finally {
		await rm(work, { recursive: true, force: true });
		if (unshown > 0)
			container.entry(
				`The worker printed ${unshown} ${unshown === 1 ? "line" : "lines"} that are not shown (they can hold names from the Takeout)`,
			);
		container.end();
		live.flush();
	}
	return result;
}

/** The image of the run is in Docker (built here when it is not and this is a development host). */
export async function prepareImage(
	ctx: JobContext<unknown>,
	deps: TakeoutJobDeps,
): Promise<string> {
	return ensureTakeoutImage(
		ctx.host.docker,
		{
			get: () => deps.store.trustedImage(),
			set: (v) => deps.store.trustImage(v),
		},
		{
			onLine: (line) => ctx.log(line),
			signal: ctx.signal,
			...(deps.context ? { context: deps.context } : {}),
		},
	).catch((error: unknown) => {
		if (ctx.signal.aborted) throw error;
		ctx.log(error instanceof Error ? error.message : String(error));
		throw new TakeoutError("worker_start", WORKER_IMAGE_MISSING);
	});
}

/** What the job's step list and the page's step list both get. */
export function cursorOf(ctx: JobContext<unknown>, tracker: Tracker) {
	return stepCursor((i, s) => {
		ctx.step(i, s);
		tracker.set(i, s);
	});
}

export const failureText = (error: unknown): string =>
	error instanceof TakeoutError
		? error.message
		: error instanceof Error
			? cleanLine(error.message, [], 300)
			: "The job failed";

// ---- takeout.survey ----

export function createTakeoutSurveyJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.survey",
		params: TakeoutSurveyParams,
		steps: () => [
			"Check the folder",
			"Prepare the worker",
			"Look at the folder",
		],
		target: () => TAKEOUT_ITEM_ID,
		// nothing is written outside neo's own state: the Takeout is only read
		readWritePaths: () => [],
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const deps = getDeps();
			const tracker = new Tracker([
				"Check the folder",
				"Prepare the worker",
				"Look at the folder",
			]);
			const steps = cursorOf(ctx, tracker);
			try {
				return await survey(ctx, deps, tracker, steps);
			} catch (error) {
				steps.fail();
				throw error;
			}
		},
	});
}

async function survey(
	ctx: JobContext<z.infer<typeof TakeoutSurveyParams>>,
	deps: TakeoutJobDeps,
	tracker: Tracker,
	steps: ReturnType<typeof stepCursor>,
) {
	const settings = deps.store.settings();
	if (!settings) throw new TakeoutError("internal", "The import is not set up");
	steps.run(0);
	ctx.progress(null, "Check the folder");
	const source = await recheck(
		deps.paths,
		settings.source,
		ctx.params.source,
		() => checkSource(deps.paths, settings.source),
		"The Takeout folder was changed; start again",
	);
	steps.next(1);
	ctx.progress(null, "Prepare the worker");
	const image = await prepareImage(ctx, deps);
	const live = createLive(
		jobDirOf(ctx),
		tracker,
		deps.clock,
		(percent, message) => ctx.progress(percent, message),
	);
	steps.next(2);
	const out = await runWorker(ctx, deps, image, {
		live,
		mode: "survey",
		input: {
			mode: "survey",
			now: deps.clock(),
			source: { ino: source.ino, dev: source.dev },
			// the index belongs to one copy: a survey does not read another's
			archiveId: settings.archiveId,
		},
		source: source.path,
		stages: SURVEY_STAGES,
		steps,
		name: `neo-takeout-${ctx.id}`,
		signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(MAX_RUN_MS)]),
	});
	if (ctx.signal.aborted) throw new Error(TAKEOUT_ERROR_TEXT.stopped);
	if (out.error)
		throw new TakeoutError(
			out.error.code,
			textOf(out.error.code, out.error.detail),
		);
	const found = TakeoutSurvey.safeParse(out.result);
	if (out.exit !== 0 || !out.done || !found.success)
		throw new Error(
			`The worker stopped without a result (exit ${out.exit}); the job log may say why`,
		);
	await saveSurvey(deps.stateDir, found.data);
	const counts = surveyCounts(found.data);
	deps.store.patch({ survey: counts });
	steps.done(2);
	return {
		parts: counts.parts,
		newParts: counts.newParts,
		missingParts: counts.missingParts,
	};
}

// ---- takeout.import ----

const IMPORT_STEPS = [
	"Check the folders",
	"Prepare the worker",
	"Read the parts",
	"Unpack the photos",
	"Match descriptions",
	"Read dates and places",
	"Look at the iCloud archive",
	"Build the report",
	"Finish",
];

/** The iCloud archive the worker is to read: its folder, what the marker must say, and which folder it is. Null: nothing to read. */
export async function icloudInput(deps: TakeoutJobDeps): Promise<{
	path: string;
	/** The folder a unit may write when it writes the archive. */
	root: string;
	spec: { digest: string; ino: number; dev: number };
} | null> {
	const archive = deps.icloudArchive?.() ?? null;
	if (!archive) return null;
	try {
		const info = await stat(archive.path);
		if (!info.isDirectory()) return null;
		return {
			path: archive.path,
			root: archive.root ?? archive.path,
			spec: { digest: archive.digest, ino: info.ino, dev: info.dev },
		};
	} catch {
		// a folder that is not there (a share that is not mounted) is "no iCloud archive" for the report, not a failure
		return null;
	}
}

/** Whether iCloud was copied while the audit read it: a run going at either end, or one that ended in between. */
export function copiedDuring(
	deps: TakeoutJobDeps,
	before: { running: boolean; unfinished?: boolean } | null,
	started: number,
): boolean {
	const after = deps.icloudCopy?.();
	return (
		before?.running === true ||
		before?.unfinished === true ||
		after?.running === true ||
		after?.unfinished === true ||
		(after?.lastRunAt ?? 0) >= started
	);
}

export function createTakeoutImportJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.import",
		params: TakeoutImportParams,
		steps: () => IMPORT_STEPS,
		target: () => TAKEOUT_ITEM_ID,
		readWritePaths: (p) => (p.root === null ? [] : [p.root]),
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const deps = getDeps();
			const tracker = new Tracker(IMPORT_STEPS);
			const steps = cursorOf(ctx, tracker);
			const report = reportRun(deps);
			try {
				return await importRun(ctx, deps, tracker, steps, report);
			} catch (error) {
				steps.fail();
				report.failed(error);
				// a stop is not a failure to show; anything else is what the page and the attention list say
				if (!ctx.signal.aborted) recordFailure(deps, error);
				throw error;
			}
		},
	});
}

/**
 * What a run does to the stored report summary. The worker clears the old report as its audit begins, so from then on the
 * summary is cleared too (the page must not show the numbers of a report that is gone), and a run that ends without a new one
 * leaves why, so that the Report tab can say it and offer "Look again" (never stuck on "being made").
 */
function reportRun(deps: TakeoutJobDeps) {
	let began = false;
	return {
		onStage(name: string) {
			if (began || (name !== "icloud" && name !== "audit")) return;
			began = true;
			deps.store.patch({ audit: null, auditFailed: null });
		},
		failed(error: unknown) {
			if (!began) return;
			deps.store.patch({
				auditFailed: {
					at: deps.clock(),
					detail: failureText(error).slice(0, 400),
				},
			});
		},
		done(audit: NonNullable<ReturnType<TakeoutStore["state"]>["audit"]>) {
			deps.store.patch({ audit, auditFailed: null });
		},
	};
}

function recordFailure(deps: TakeoutJobDeps, error: unknown): void {
	const state = deps.store.state();
	if (!state.settings) return;
	const code: TakeoutErrorCode =
		error instanceof TakeoutError ? error.code : "internal";
	const previous = state.lastImport;
	deps.store.patch({
		lastImport: {
			at: deps.clock(),
			seconds: 0,
			partsRead: previous?.partsRead ?? 0,
			damagedParts: previous?.damagedParts ?? 0,
			incompleteParts: previous?.incompleteParts ?? 0,
			counts: previous?.counts ?? emptyTakeoutCounts(),
			error: { code, detail: failureText(error).slice(0, 400) },
		},
	});
}

async function importRun(
	ctx: JobContext<z.infer<typeof TakeoutImportParams>>,
	deps: TakeoutJobDeps,
	tracker: Tracker,
	steps: ReturnType<typeof stepCursor>,
	report: ReturnType<typeof reportRun>,
) {
	const settings = deps.store.settings();
	if (!settings) throw new TakeoutError("internal", "The import is not set up");
	steps.run(0);
	ctx.progress(null, "Check the folders");
	const source = await recheck(
		deps.paths,
		settings.source,
		ctx.params.source,
		() => checkSource(deps.paths, settings.source),
		"The Takeout folder was changed; start again",
	);
	const archive = await recheck(
		deps.paths,
		settings.archive,
		ctx.params.archive,
		() => checkArchive(deps.paths, settings.archive, settings.archiveId),
		"The folder of the copy was changed; start again",
	);
	if (
		overlapRefused([source.path, archive.path, ...deps.icloudFolders()]) !==
		null
	)
		throw new TakeoutError("overlap");
	// a copy in the home folder: the server looked at its disk when it started the job (this unit cannot) and said what to keep free
	const disk = await archiveDisk(deps.paths, settings.archive, archive.path);
	const reserveBytes =
		disk?.reserveBytes ?? ctx.params.reserveBytes ?? icloudReserve(0, false);
	if (disk && disk.freeBytes < reserveBytes) {
		const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
		throw new TakeoutError(
			"storage_full",
			`${TAKEOUT_ERROR_TEXT.storage_full} This host's disk has ${gb(disk.freeBytes)} free and neod keeps ${gb(reserveBytes)} free for itself.`,
		);
	}
	steps.next(1);
	ctx.progress(null, "Prepare the worker");
	const image = await prepareImage(ctx, deps);
	const live = createLive(
		jobDirOf(ctx),
		tracker,
		deps.clock,
		(percent, message) => ctx.progress(percent, message),
	);
	steps.next(2);
	const started = deps.clock();
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(MAX_RUN_MS)]);
	const icloudNow = await icloudInput(deps);
	const copyBefore = deps.icloudCopy?.() ?? null;
	const out = await runWorker(ctx, deps, image, {
		live,
		mode: "import",
		input: {
			mode: "import",
			now: started,
			zone: deps.zone?.() ?? hostZone(),
			icloud: icloudNow?.spec ?? null,
			icloudCopying:
				copyBefore?.running === true || copyBefore?.unfinished === true,
			source: { ino: source.ino, dev: source.dev },
			archive: {
				id: settings.archiveId,
				requireShare: settings.archive.share !== null,
				// the folder that was checked, so that it cannot be swapped for another one in between
				ino: archive.ino,
				dev: archive.dev,
				reserveBytes,
			},
		},
		source: source.path,
		archive: archive.path,
		...(icloudNow ? { icloud: icloudNow.path } : {}),
		stages: IMPORT_STAGES,
		onStage: report.onStage,
		steps,
		name: `neo-takeout-${ctx.id}`,
		signal,
	});
	if (ctx.signal.aborted) throw new Error(TAKEOUT_ERROR_TEXT.stopped);
	if (signal.aborted)
		throw new Error(
			"The import took more than 48 hours. It goes on where it was at the next run.",
		);
	if (out.error)
		throw new TakeoutError(
			out.error.code,
			textOf(out.error.code, out.error.detail),
		);
	const found = ImportResult.safeParse(out.result);
	if (out.exit !== 0 || !out.done || !found.success)
		throw new Error(
			`The worker stopped without a result (exit ${out.exit}); the job log may say why`,
		);
	const result = found.data;
	// The worker wrote the index: it is checked once more before anything reads it (a damaged file is said, not shown)
	if (!deps.mock) checkIndex(deps);
	await saveSurvey(deps.stateDir, result.survey);
	deps.store.setArchiveId(result.archiveId);
	deps.store.patch({
		survey: surveyCounts(result.survey),
		lastImport: {
			at: deps.clock(),
			seconds: result.seconds,
			partsRead: result.partsRead,
			damagedParts: result.damagedParts,
			incompleteParts: result.incompleteParts,
			counts: result.counts,
			error: null,
		},
	});
	report.done({
		at: deps.clock(),
		icloud: result.audit.icloud,
		copying: result.audit.copying || copiedDuring(deps, copyBefore, started),
		zoneFallback: result.audit.zoneFallback,
	});
	steps.done(8);
	return {
		files: result.counts.files,
		occurrences: result.counts.occurrences,
		bytes: result.counts.bytes,
		partsRead: result.partsRead,
	};
}

/** `PRAGMA quick_check` of the index the worker just wrote. */
export function checkIndex(deps: TakeoutJobDeps): void {
	try {
		const index = openIndex(indexFile(deps.stateDir));
		try {
			if (!index.quickCheck())
				throw new TakeoutError(
					"internal",
					"The index of the import is damaged. Look at the folders again, then import once more.",
				);
		} finally {
			index.close();
		}
	} catch (error) {
		if (error instanceof IndexRefused)
			throw new TakeoutError(
				error.reason === "newer" ? "index_newer" : "internal",
				error.message,
			);
		throw error;
	}
}

// ---- takeout.audit ----

const AUDIT_STEPS = [
	"Check the folders",
	"Prepare the worker",
	"Look at the iCloud archive",
	"Build the report",
];

export const TakeoutAuditParams = z.strictObject({
	archive: Path,
	...WhoParams,
});

/** The report again, from the index and the iCloud archive: both are only read, and nothing is written but neo's own index. */
export function createTakeoutAuditJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.audit",
		params: TakeoutAuditParams,
		steps: () => AUDIT_STEPS,
		target: () => TAKEOUT_ITEM_ID,
		// nothing is written outside neo's own state
		readWritePaths: () => [],
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const deps = getDeps();
			const tracker = new Tracker(AUDIT_STEPS);
			const steps = cursorOf(ctx, tracker);
			const report = reportRun(deps);
			try {
				return await auditRun(ctx, deps, tracker, steps, report);
			} catch (error) {
				steps.fail();
				report.failed(error);
				throw error;
			}
		},
	});
}

async function auditRun(
	ctx: JobContext<z.infer<typeof TakeoutAuditParams>>,
	deps: TakeoutJobDeps,
	tracker: Tracker,
	steps: ReturnType<typeof stepCursor>,
	report: ReturnType<typeof reportRun>,
) {
	const settings = deps.store.settings();
	if (!settings?.archiveId)
		throw new TakeoutError("internal", "Import the photos first");
	steps.run(0);
	ctx.progress(null, "Check the folders");
	// this unit may write no folder (`readWritePaths`), so it sees the copy read-only: EROFS says nothing here
	const archive = await recheck(
		deps.paths,
		settings.archive,
		ctx.params.archive,
		() =>
			checkArchive(
				{ ...deps.paths, sandboxed: true },
				settings.archive,
				settings.archiveId,
			),
		"The folder of the copy was changed; start again",
	);
	steps.next(1);
	ctx.progress(null, "Prepare the worker");
	const image = await prepareImage(ctx, deps);
	const live = createLive(
		jobDirOf(ctx),
		tracker,
		deps.clock,
		(percent, message) => ctx.progress(percent, message),
	);
	steps.next(2);
	const started = deps.clock();
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(MAX_RUN_MS)]);
	const icloudNow = await icloudInput(deps);
	const copyBefore = deps.icloudCopy?.() ?? null;
	const out = await runWorker(ctx, deps, image, {
		live,
		mode: "audit",
		input: {
			mode: "audit",
			now: started,
			zone: deps.zone?.() ?? hostZone(),
			// the index belongs to one copy: an audit does not read another's
			archiveId: settings.archiveId,
			icloud: icloudNow?.spec ?? null,
			icloudCopying:
				copyBefore?.running === true || copyBefore?.unfinished === true,
		},
		archive: archive.path,
		archiveReadOnly: true,
		...(icloudNow ? { icloud: icloudNow.path } : {}),
		stages: AUDIT_STAGES,
		onStage: report.onStage,
		steps,
		name: `neo-takeout-${ctx.id}`,
		signal,
	});
	if (ctx.signal.aborted) throw new Error(TAKEOUT_ERROR_TEXT.stopped);
	if (signal.aborted)
		throw new Error(
			"The report took more than 48 hours. Start it again to go on.",
		);
	if (out.error)
		throw new TakeoutError(
			out.error.code,
			textOf(out.error.code, out.error.detail),
		);
	const found = AuditRunResult.safeParse(out.result);
	if (out.exit !== 0 || !out.done || !found.success)
		throw new Error(
			`The worker stopped without a result (exit ${out.exit}); the job log may say why`,
		);
	if (!deps.mock) checkIndex(deps);
	const result = found.data;
	report.done({
		at: deps.clock(),
		icloud: result.audit.icloud,
		copying: result.audit.copying || copiedDuring(deps, copyBefore, started),
		zoneFallback: result.audit.zoneFallback,
	});
	steps.done(3);
	return { icloud: result.audit.icloud, seconds: result.seconds };
}

// ---- takeout.folder ----

export function createTakeoutFolderJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.folder",
		params: TakeoutFolderParams,
		steps: () => ["Make the folder"],
		target: (p) => p.folder,
		readWritePaths: (p) => [p.root],
		async run(ctx) {
			const { share, folder } = ctx.params;
			ctx.step(0, "running");
			const path = await makeFolder(getDeps().paths, { share, folder });
			ctx.step(0, "done");
			return { path };
		},
	});
}

export const takeoutSurveyJob = createTakeoutSurveyJob(envTakeoutJobDeps);
export const takeoutImportJob = createTakeoutImportJob(envTakeoutJobDeps);
export const takeoutAuditJob = createTakeoutAuditJob(envTakeoutJobDeps);
export const takeoutFolderJob = createTakeoutFolderJob(envTakeoutJobDeps);
