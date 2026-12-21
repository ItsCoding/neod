import { renameSync, writeFileSync } from "node:fs";
import {
	chmod,
	chown,
	lstat,
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	ICLOUD_ERROR_TEXT,
	ICLOUD_ITEM_ID,
	ICLOUD_SIGN_IN_CODES,
	type ICloudAccountConfig,
	ICloudDestination,
	type ICloudDisk,
	type ICloudErrorCode,
	type ICloudLastRun,
	type ICloudPart,
	type ICloudProblem,
	type ICloudSkip,
	type ICloudTestResult,
	icloudReserve,
	NeoError,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import { defineJob, type JobContext } from "../../jobs/service.js";
import { createNotify } from "../../notify/wiring.js";
import { envJobDeps } from "../../stacks/job-deps.js";
import { hostZone } from "../time.js";
import { ICloudAccount, type SessionFiles } from "./account.js";
import { type Announcer, createAnnouncer } from "./announce.js";
import {
	knownNotes,
	parseEvent,
	type WorkerEvent,
	type WorkerTotals,
} from "./events.js";
import { ensureICloudImage } from "./image.js";
import { immichEndpoint } from "./immich.js";
import {
	checkArchive,
	checkTarget,
	DEFAULT_ROOTS,
	diskOf,
	ICloudError,
	makeFolder,
	type PathDeps,
} from "./paths.js";
import {
	cleanLine,
	containerLog,
	type RunMode,
	RunTracker,
	stepCursor,
	Throttled,
} from "./run-state.js";
import { cleanSummary } from "./summary.js";

// The three jobs of the iCloud archive. The copy itself is a confined container of the worker image; the job hands it the
// sign-in in files of its own folder (never in parameters, arguments or the environment), follows what it says and keeps
// the session it brings back.

export interface ICloudJobDeps {
	account: ICloudAccount;
	paths: PathDeps;
	clock: () => number;
	zone: () => string;
	/** `<uid>:<gid>` of neo: the worker writes the archive as neo. */
	user: string;
	/** How long a scheduled run waits before it tries again after Apple or the network failed. */
	retryMs: readonly number[];
	codeWaitSeconds: number;
	/** The heads-up before a scheduled run; none: such a run starts at once. */
	announce?: Announcer;
	/** The worker's build folder; the shipped one by default. */
	context?: string;
}

export const userOfProcess = () =>
	`${process.getuid?.() ?? 65534}:${process.getgid?.() ?? 65534}`;

export function envICloudJobDeps(): ICloudJobDeps {
	const env = envJobDeps();
	return {
		account: new ICloudAccount(env.db, env.secrets, env.clock),
		paths: { roots: DEFAULT_ROOTS },
		clock: env.clock,
		zone: hostZone,
		user: userOfProcess(),
		retryMs: [5, 20, 60].map((minutes) => minutes * 60_000),
		codeWaitSeconds: 300,
		// a job process builds the notification service from the same database and vault as the server
		announce: createAnnouncer(
			createNotify({
				db: env.db,
				secrets: env.secrets,
				clock: env.clock,
				origins: (process.env.NEO_ORIGINS ?? "")
					.split(",")
					.map((origin) => origin.trim())
					.filter(Boolean),
			}),
		),
	};
}

export const ICLOUD_LABEL = "dev.neo.icloud";

/** What the owner is told when the worker's image is not in Docker (a failed build says so too). */
export const WORKER_IMAGE_MISSING =
	"The iCloud worker image is missing; install again or run the installer (stage 72).";

/** What a problem says in a job's message or a run's note: the text of its code, and for a worker that did not start the reason. */
export const problemText = (problem: ICloudProblem): string =>
	problem.code === "worker_start" && problem.detail
		? `${ICLOUD_ERROR_TEXT.worker_start.replace(/\.$/, "")}: ${problem.detail}`
		: ICLOUD_ERROR_TEXT[problem.code];

/** What Docker said when it could not make the worker's container, in the owner's words (no image, daemon down, ...). */
export const startFailure = (
	error: unknown,
	clean: (text: string) => string,
) =>
	error instanceof NeoError &&
	error.code === "NOT_FOUND" &&
	/image/i.test(error.message)
		? WORKER_IMAGE_MISSING
		: clean(error instanceof Error ? error.message : String(error));
/** A first copy of a large library takes days; the next run goes on where this one was. */
const MAX_RUN_MS = 48 * 3_600_000;
/** A cancel lets the worker save its list of copied files. */
const STOP_SECONDS = 150;

/** `<job dir>/state.json`: what the server shows while the job runs. */
export const stateFile = (jobDir: string) => join(jobDir, "state.json");
/** `<job dir>/work` is what the worker sees as `/job`. */
export const codeFile = (jobDir: string) => join(jobDir, "work", "code");

/** What is written at once; the rest goes through the throttle. */
const URGENT = new Set<WorkerEvent["event"]>([
	"stage",
	"code",
	"code-rejected",
	"signed-in",
	"error",
	"done",
]);

/** What the page shows of the running job: the tracker's view, written to `state.json` at most once a second. */
interface Live {
	tracker: RunTracker;
	touch(urgent?: boolean): void;
	flush(): void;
}

function createLive(
	ctx: JobContext<unknown>,
	deps: ICloudJobDeps,
	secrets: readonly string[],
): Live {
	const dir = jobDirOf(ctx);
	const tracker = new RunTracker({ secrets });
	const throttled = new Throttled(
		() => {
			// the server reads this while the job writes it: replace, never truncate
			writeFileSync(
				`${stateFile(dir)}.tmp`,
				JSON.stringify(tracker.snapshot()),
				{
					mode: 0o600,
				},
			);
			renameSync(`${stateFile(dir)}.tmp`, stateFile(dir));
			ctx.progress(tracker.snapshot().percent, tracker.words(deps.zone()));
		},
		deps.clock,
		1000,
	);
	return {
		tracker,
		touch: (urgent) => throttled.touch(urgent),
		flush: () => throttled.flush(),
	};
}

interface WorkerRun {
	live: Live;
	/** Called when the worker has signed in to Apple (the job's own step moves on). */
	onSignedIn?: () => void;
	input: Record<string, unknown>;
	/** The sign-in of the last run; empty for Immich. */
	session: SessionFiles;
	/** The folders the worker sees: `/archive` (the legacy folder), or `/drive` and `/photos`. */
	folders?: { path: string; target: Mount; readOnly: boolean }[];
	/** Who the container is when it is not neo (a target in the login user's home folder, see `workerUser`). */
	who?: Who;
	joinNetwork?: string | null;
	name: string;
	signal: AbortSignal;
}

type Mount = "/archive" | "/drive" | "/photos";

interface Who {
	user: string;
	groupAdd: number[];
}

interface WorkerResult {
	exit: number;
	error: ICloudProblem | null;
	done: Extract<WorkerEvent, { event: "done" }> | null;
	totals: WorkerTotals | null;
	skipped: ICloudSkip[];
	signedIn: boolean;
	session: SessionFiles;
	driveFolders: string[] | null;
	probe: { sharedLibrary: boolean | null; sharedAlbums: number | null } | null;
	immichPending: number | null;
}

const jobDirOf = (ctx: { dir?: string }): string => {
	if (!ctx.dir) throw new Error("This job has no folder of its own");
	return ctx.dir;
};

/** The worker can write next to `dir`: it is never followed as a link to somewhere else of neo's. */
export async function readSession(dir: string): Promise<SessionFiles> {
	const out: SessionFiles = {};
	if (!(await lstat(dir)).isDirectory()) return out;
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		out[entry.name] = (await readFile(join(dir, entry.name))).toString(
			"base64",
		);
	}
	return out;
}

/** Runs the worker once and collects what it said. Its work folder, with the password, is gone afterwards. */
async function runWorker(
	ctx: JobContext<unknown>,
	deps: ICloudJobDeps,
	image: string,
	run: WorkerRun,
): Promise<WorkerResult> {
	const dir = jobDirOf(ctx);
	const work = join(dir, "work");
	const sessionDir = join(work, "session");
	await rm(work, { recursive: true, force: true });
	await mkdir(sessionDir, { recursive: true, mode: 0o700 });
	// A worker that is not neo (the login user) reads and writes its sign-in here as a member of the group `neo-stacks`: the
	// folder is neo's, group `neo-stacks`, mode 2770, and nothing in it is readable by anybody else.
	const gid = run.who?.groupAdd[0];
	const shared = async (path: string, mode: number) => {
		if (gid === undefined) return;
		await chown(path, -1, gid);
		await chmod(path, mode);
	};
	await shared(work, 0o2770);
	await shared(sessionDir, 0o2770);
	for (const [name, data] of Object.entries(run.session)) {
		const file = join(sessionDir, name);
		await writeFile(file, Buffer.from(data, "base64"), { mode: 0o600 });
		await shared(file, 0o660);
	}
	await writeFile(join(work, "input.json"), JSON.stringify(run.input), {
		mode: 0o600,
	});
	await shared(join(work, "input.json"), 0o660);

	const result: WorkerResult = {
		exit: 1,
		error: null,
		done: null,
		totals: null,
		skipped: [],
		signedIn: false,
		session: {},
		driveFolders: null,
		probe: null,
		immichPending: null,
	};
	const { live } = run;
	const mode = run.input.mode as RunMode;
	let logged = 0;
	// What the container says goes to the job log in its order with the job's own entries (see `containerLog`): the first lines
	// at once, the last ones before the next entry and at the end, so that a closing traceback is never lost. A line that
	// cleans to nothing is not logged.
	const container = containerLog((line) => ctx.log(line));
	const say = (text: string) => {
		const clean = live.tracker.clean(text, 300);
		if (clean) container.say(clean);
	};
	const note = (text: string) => container.entry(text);

	const on = (event: WorkerEvent) => {
		// what the page shows: the steps, the counts, the last lines; written at most once a second, at once for a new step
		live.tracker.event(event);
		// only what changes the steps or asks the owner for something is written at once; counts and lines wait for the
		// throttle (a Drive of thousands of odd items says a line and a `skipped` for each), and the rest changes nothing
		if (URGENT.has(event.event)) live.touch(true);
		else if (event.event === "progress" || event.event === "log") live.touch();
		switch (event.event) {
			case "stage":
				note(live.tracker.label(event.name));
				break;
			case "code":
				note("Waiting for the verification code Apple sent");
				break;
			case "code-rejected":
				note("That code was not accepted");
				break;
			case "signed-in":
				result.signedIn = true;
				note("Signed in");
				run.onSignedIn?.();
				break;
			case "progress": {
				const { event: _event, where: _where, ...progress } = event;
				result.totals = progress;
				break;
			}
			case "log":
				say(event.message);
				break;
			case "skipped":
				if (result.skipped.length < 100)
					result.skipped.push({
						path: event.path.slice(0, 1000),
						reason: event.reason,
					});
				// The job log is read by API tokens and the Assistant: no file names in it. The names are in `.neo/skipped.json`
				// and on the iCloud page.
				if (++logged <= 200) note(`An item was not saved (${event.reason})`);
				break;
			case "drive-folders":
				result.driveFolders = event.names.slice(0, 1000);
				break;
			case "probe":
				result.probe = {
					sharedLibrary: event.sharedLibrary,
					sharedAlbums: event.sharedAlbums,
				};
				break;
			case "archive":
				if (event.initialised) deps.account.markInitialised(event.part);
				break;
			case "done":
				result.done = event;
				if (event.totals) result.totals = { ...event.totals };
				break;
			case "immich-done":
				result.immichPending = event.pending;
				break;
			case "error":
				result.error = {
					code: event.code,
					detail: live.tracker.clean(event.detail, 300),
				};
				container.entry(
					`${ICLOUD_ERROR_TEXT[event.code]} ${result.error.detail}`.trim(),
					true,
				);
				break;
		}
	};

	try {
		live.tracker.begin(mode);
		live.touch(true);
		const mounts = [
			{ type: "bind" as const, source: work, target: "/job", readOnly: false },
		];
		for (const folder of run.folders ?? [])
			mounts.push({
				type: "bind",
				source: folder.path,
				target: folder.target,
				readOnly: folder.readOnly,
			});
		let heard = false;
		try {
			const out = await ctx.host.docker.runOnce({
				image,
				args: [],
				mounts,
				user: run.who?.user ?? deps.user,
				...(run.who?.groupAdd.length
					? { groupAdd: run.who.groupAdd.map(String) }
					: {}),
				network: "bridge",
				...(run.joinNetwork ? { joinNetwork: run.joinNetwork } : {}),
				confined: { memoryMiB: 1536, pids: 256, cpus: 2 },
				labels: { [ICLOUD_LABEL]: "1", "dev.neo.job": ctx.id },
				name: run.name,
				signal: run.signal,
				onLine: (line) => {
					const event = parseEvent(line);
					if (event) {
						heard = true;
						on(event);
					}
					// a traceback or a library's warning; the job log redacts like everywhere
					else if (line.trim()) {
						say(line);
						live.tracker.line(line);
						live.touch();
					}
				},
			});
			result.exit = out.code;
		} catch (error) {
			// Docker failing to make the container (the image is gone, the daemon is down) is neither Apple's nor Immich's
			// answer. A stop, or an error after the worker spoke (a timeout), is not that.
			if (heard || ctx.signal.aborted || run.signal.aborted) throw error;
			result.error = {
				code: "worker_start",
				detail: startFailure(error, (t) => live.tracker.clean(t, 300)),
			};
			container.entry(problemText(result.error), true);
		}
	} finally {
		// also after a stop: a refreshed session saves the owner a verification code
		result.session = await readSession(sessionDir).catch(() => ({}));
		if (result.signedIn) deps.account.saveSession(result.session);
		await rm(work, { recursive: true, force: true });
		container.end();
		// no step is left running after a failure or a Stop
		live.tracker.end(
			result.exit === 0 && !result.error && result.done ? "ok" : "failed",
		);
		live.flush();
	}
	return result;
}

type Steps = ReturnType<typeof stepCursor>;

/** One folder the worker writes: the legacy folder, or the folder of one part. */
interface Folder {
	part: ICloudPart | "legacy";
	mount: Mount;
	path: string;
	/** The folder that was checked, so that it cannot be swapped for another one in between; null for the home folder. */
	ino: number | null;
	dev: number | null;
	/** The disk of a folder on this host. */
	disk: ICloudDisk | null;
	/** What the copy leaves free: much where the folder shares its disk with neo itself. */
	reserveBytes: number;
	/** On a NAS share: the worker checks that it is mounted. */
	share: boolean;
}

interface Prepared {
	settings: ICloudAccountConfig;
	password: string;
	folders: Folder[];
	/** The container's account when it is not neo. */
	who: Who | undefined;
	image: string;
}

const CHANGED = "The archive folder was changed; start the run again";

/** The image of the run is in Docker. */
async function requireImage(
	docker: Pick<DockerDriver, "images">,
	id: string,
): Promise<void> {
	if (!(await docker.images()).some((i) => i.id === id))
		throw new ICloudError("worker_start", WORKER_IMAGE_MISSING);
}

/** The checks every run starts with, and the worker's image. */
async function prepare(
	ctx: JobContext<RunFolders>,
	deps: ICloudJobDeps,
	steps: Steps,
): Promise<Prepared> {
	const settings = deps.account.settings();
	if (!settings) throw new Error("iCloud is not connected");
	steps.run(0);
	ctx.progress(null, "Check the archive");
	const password = deps.account.password();
	if (password === null)
		throw new Error(
			"The saved Apple password cannot be read; enter it again on the iCloud page",
		);
	const folders: Folder[] = [];
	const { email } = settings;
	if (settings.legacy) {
		const archive = await checkArchive(deps.paths, settings.legacy, {
			email,
			initialised: deps.account.initialised(),
		});
		if (archive.path !== ctx.params.path) throw new Error(CHANGED);
		const disk =
			settings.legacy.share === null
				? await diskOf(deps.paths, archive.path)
				: null;
		folders.push({
			part: "legacy",
			mount: "/archive",
			path: archive.path,
			ino: archive.ino,
			dev: archive.dev,
			disk,
			reserveBytes: disk?.reserveBytes ?? icloudReserve(0, false),
			share: settings.legacy.share !== null,
		});
	} else {
		for (const part of ["drive", "photos"] as const) {
			const target = settings[part];
			if (!target) continue;
			const given = ctx.params[part];
			if (!given) throw new Error(CHANGED);
			if (target.place === "share") {
				const found = await checkTarget(
					deps.paths,
					target,
					{ email, initialised: deps.account.initialised(part) },
					part,
				);
				if (found.path !== given.path) throw new Error(CHANGED);
				folders.push({
					part,
					mount: `/${part}`,
					path: found.path,
					ino: found.ino,
					dev: found.dev,
					disk: null,
					reserveBytes: found.reserveBytes,
					share: true,
				});
			} else {
				// The home folder is the login user's: neo.service cannot look into it, and must not. The server looked when it
				// started this run (`HomeTargets`: no link, no dot folder); the worker looks again inside the container.
				folders.push({
					part,
					mount: `/${part}`,
					path: given.path,
					ino: null,
					dev: null,
					disk: null,
					reserveBytes: given.reserveBytes,
					share: false,
				});
			}
		}
	}
	steps.next(1);
	ctx.progress(null, "Prepare the worker");
	// By ID: the name of the image is one any stack or image build could take. Read once: every container of this run (the
	// copy, the Immich step) runs this ID, also when a deploy installs another release meanwhile. An image that is not there
	// is built here (a development host); when that fails too the run stops now, before Apple is asked for anything.
	const image = await ensureICloudImage(
		ctx.host.docker,
		{
			get: () => deps.account.trustedImage(),
			set: (v) => deps.account.trustImage(v),
		},
		{
			onLine: (line) => ctx.log(line),
			signal: ctx.signal,
			...(deps.context ? { context: deps.context } : {}),
		},
	).catch((error: unknown) => {
		if (ctx.signal.aborted) throw error;
		ctx.log(error instanceof Error ? error.message : String(error));
		throw new ICloudError("worker_start", WORKER_IMAGE_MISSING);
	});
	steps.done(1);
	return {
		settings,
		password,
		folders,
		who: whoOf(ctx.params),
		image,
	};
}

/** The account of the container, as the server chose it (never root: the parameters refuse it). */
const whoOf = (params: {
	user?: string | undefined;
	groupAdd?: number[] | undefined;
}): Who | undefined =>
	params.user
		? { user: params.user, groupAdd: params.groupAdd ?? [] }
		: undefined;

const folderInput = (deps: ICloudJobDeps, f: Folder) => ({
	initialised: deps.account.initialised(
		f.part === "legacy" ? undefined : f.part,
	),
	requireShare: f.share,
	// the folder that was checked, so that it cannot be swapped for another one in between
	ino: f.ino,
	dev: f.dev,
	reserveBytes: f.reserveBytes,
});

const workerInput = (
	deps: ICloudJobDeps,
	p: Prepared,
	mode: "sync" | "test",
	interactive: boolean,
) => ({
	mode,
	email: p.settings.email,
	password: p.password,
	interactive,
	content: p.settings.content,
	zone: deps.zone(),
	codeWaitSeconds: deps.codeWaitSeconds,
	...(p.settings.legacy
		? { archive: folderInput(deps, p.folders[0] as Folder) }
		: {
				targets: Object.fromEntries(
					p.folders.map((f) => [f.part, folderInput(deps, f)]),
				),
			}),
});

/** Hands the archive to Immich (`sync`) or only asks whether that would work (`check`). */
async function immich(
	ctx: JobContext<unknown>,
	deps: ICloudJobDeps,
	p: Prepared,
	check: boolean,
	signal: AbortSignal,
	live: Live,
): Promise<{ pending: number | null; error: ICloudProblem | null }> {
	const chosen = p.settings.immich;
	const key = deps.account.immichKey();
	try {
		if (!chosen || key === null)
			throw new ICloudError(
				"immich_auth",
				"The saved Immich API key cannot be read; enter it again",
			);
		const photos = p.folders.find((f) => f.part === "photos");
		const legacy = p.folders.find((f) => f.part === "legacy");
		const shown = photos?.path ?? join(legacy?.path ?? "", "Photos");
		const endpoint = immichEndpoint(
			await ctx.host.docker.containers({ all: true }),
			chosen,
			shown,
		);
		live.tracker.hide(key);
		// the run's one image: it was there when the run started, and an install keeps the image of every release it keeps. If
		// it is gone anyway, that is said as what it is, without a container that cannot start
		await requireImage(ctx.host.docker, p.image);
		const out = await runWorker(ctx, deps, p.image, {
			live,
			input: {
				mode: check ? "immich-test" : "immich",
				immich: {
					url: endpoint.url,
					key,
					library: chosen.library,
					path: endpoint.importPath,
					// a folder that holds only Photos also holds what Immich must not import (the hidden album, shared albums, ours)
					exclude: photos ? IMMICH_EXCLUDE : [],
				},
			},
			session: {},
			...(check
				? {}
				: {
						// the worker reads `.neo/library.json` of the folder of the pictures, as it always did
						folders: [
							{
								path: (photos ?? legacy)?.path ?? "",
								target: "/archive" as const,
								readOnly: true,
							},
						],
						who: p.who,
					}),
			joinNetwork: endpoint.joinNetwork,
			name: `neo-icloud-${ctx.id}-immich`,
			signal,
		});
		if (out.error) return { pending: null, error: out.error };
		if (out.exit !== 0 || !out.done)
			return {
				pending: null,
				error: { code: "immich_failed", detail: "The worker stopped" },
			};
		return { pending: out.immichPending, error: null };
	} catch (error) {
		// the archive is saved already: whatever goes wrong here is said, not a failed copy
		if (ctx.signal.aborted) throw error;
		const message = live.tracker.clean(
			error instanceof Error ? error.message : String(error),
			300,
		);
		ctx.log(message);
		return {
			pending: null,
			error: {
				code: error instanceof ICloudError ? error.code : "immich_failed",
				detail: message,
			},
		};
	}
}

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		if (signal.aborted) done();
		else signal.addEventListener("abort", done, { once: true });
	});

/** What a run needs of the folder of one part: where Docker mounts it, the share's mount a job unit may write below, the reserve. */
const RunTarget = z.strictObject({
	path: NormalisedAbsolutePath,
	/** The share's mount; null for the home folder, which neo never writes. */
	root: NormalisedAbsolutePath.nullable(),
	reserveBytes: z.number().int().nonnegative(),
});

/**
 * The folders of a run: `path` and `root` for an account with one legacy folder (as they always were), or a folder for each part.
 * `user` and `groupAdd` say who the container is when a folder is the login user's (`workerUser`); never root (0 is refused).
 */
const Folders = {
	path: NormalisedAbsolutePath.optional(),
	root: NormalisedAbsolutePath.optional(),
	drive: RunTarget.nullable().optional(),
	photos: RunTarget.nullable().optional(),
	user: z
		.string()
		.regex(/^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/)
		.optional(),
	groupAdd: z.array(z.number().int().min(1).max(2147483647)).max(4).optional(),
};
type RunFolders = {
	path?: string | undefined;
	drive?: z.infer<typeof RunTarget> | null | undefined;
	photos?: z.infer<typeof RunTarget> | null | undefined;
	user?: string | undefined;
	groupAdd?: number[] | undefined;
};

/** What a job unit may write: the legacy root, or the mounts of the shares that hold a part. */
export const writableRoots = (p: {
	root?: string | undefined;
	drive?: { root: string | null } | null | undefined;
	photos?: { root: string | null } | null | undefined;
}): string[] => [
	...new Set(
		[p.root, p.drive?.root, p.photos?.root].filter(
			(root): root is string => typeof root === "string",
		),
	),
];

/** Immich leaves out what only neod or the owner's hidden album holds. */
const IMMICH_EXCLUDE = ["**/Hidden/**", "**/Shared Albums/**", "**/.neo/**"];

export const ICloudSyncParams = z.strictObject({
	/** The `backup_run` row this job reports into. */
	runId: z.string().min(1).max(64),
	trigger: z.enum(["manual", "scheduled"]),
	/** Somebody is at the item's page to enter a verification code. */
	interactive: z.boolean(),
	/** The archive folders, and the mounts they lie in. */
	...Folders,
	immich: z.boolean(),
	/** A scheduled run that tells the owner a minute before it signs in to Apple (absent in a job of an older neo: no). */
	announce: z.boolean().optional(),
});

/** Where the "Announce" step stands in the job's list when there is one: after the worker is ready, before the sign-in. */
const ANNOUNCE_AT = 2;

export function createICloudSyncJob(getDeps: () => ICloudJobDeps) {
	return defineJob({
		kind: "icloud.sync",
		params: ICloudSyncParams,
		steps: (p) => [
			"Check the archive",
			"Prepare the worker",
			...(p.announce ? ["Announce"] : []),
			"Sign in to Apple",
			"Copy from iCloud",
			...(p.immich ? ["Update Immich"] : []),
		],
		target: () => ICLOUD_ITEM_ID,
		readWritePaths: (p) => writableRoots(p),
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			// the steps after the worker is ready move one place when there is an "Announce" step
			const shift = ctx.params.announce ? 1 : 0;
			const steps = stepCursor((i, s) =>
				ctx.step(i >= ANNOUNCE_AT ? i + shift : i, s),
			);
			try {
				return await sync(ctx, getDeps(), steps);
			} catch (error) {
				// a failure or a Stop marks the step it came in: none is left "running"
				steps.fail();
				throw error;
			}
		},
	});
}

/**
 * The heads-up before a sign-in of a scheduled run, the first and every try again (Apple asks the owner to confirm each of them):
 * a push message, then one minute of waiting, then the sign-in. The wait is a step of the job, so Stop ends it at once and the run
 * is a job like any other (it survives a restart of neo). A message that cannot be sent is said in the log and the run goes on
 * without waiting; it is never a failure of the run. Returns whether it waited the minute.
 */
async function announceRun(
	ctx: JobContext<z.infer<typeof ICloudSyncParams>>,
	deps: ICloudJobDeps,
	live: Live,
): Promise<boolean> {
	const announce = deps.announce;
	if (!announce) return false;
	const stopped = () => {
		live.tracker.end("failed");
		live.flush();
		ctx.step(ANNOUNCE_AT, "failed");
		return new Error(ICLOUD_ERROR_TEXT.stopped);
	};
	ctx.step(ANNOUNCE_AT, "running");
	const told = await Promise.race([
		announce.send(),
		new Promise<"stopped">((resolve) => {
			if (ctx.signal.aborted) resolve("stopped");
			else
				ctx.signal.addEventListener("abort", () => resolve("stopped"), {
					once: true,
				});
		}),
	]);
	if (told === "stopped" || ctx.signal.aborted) throw stopped();
	if (told === "off") {
		// switched off in Backups › Settings › Notifications: nothing was announced, so the step is not "done"
		ctx.log("The heads-up is switched off in Settings › Notifications");
		ctx.step(ANNOUNCE_AT, "pending");
		return false;
	}
	live.tracker.announce();
	if (told === "none") {
		ctx.log("No notification could be sent");
		live.tracker.announced("none");
		live.touch(true);
		ctx.step(ANNOUNCE_AT, "done");
		return false;
	}
	ctx.log("Told you that the backup starts in 1 minute");
	live.touch(true);
	await (announce.wait ?? sleep)(announce.waitMs, ctx.signal);
	if (ctx.signal.aborted) throw stopped();
	live.tracker.announced("told");
	live.touch(true);
	ctx.step(ANNOUNCE_AT, "done");
	return true;
}

async function sync(
	ctx: JobContext<z.infer<typeof ICloudSyncParams>>,
	deps: ICloudJobDeps,
	steps: Steps,
) {
	const p = ctx.params;
	const prepared = await prepare(ctx, deps, steps);
	// no sign-in to Apple (and no code on the owner's phone) for a copy that would stop at once; each folder has its own disk
	for (const f of prepared.folders)
		if (f.disk && f.disk.freeBytes < f.reserveBytes) {
			const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
			throw new Error(
				`${ICLOUD_ERROR_TEXT.storage_full} This host's disk has ${gb(f.disk.freeBytes)} free and neod keeps ${gb(f.reserveBytes)} free for itself.`,
			);
		}
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(MAX_RUN_MS)]);
	const live = createLive(ctx, deps, [
		prepared.settings.email,
		prepared.password,
	]);
	if (p.announce) await announceRun(ctx, deps, live);
	// how long the copy itself took: the time of the worker's runs, not the heads-up, the waits between tries or Immich
	let copyMs = 0;

	let out: WorkerResult;
	for (let attempt = 0; ; attempt += 1) {
		if (attempt > 0) steps.reset(3);
		steps.run(2);
		const began = deps.clock();
		out = await runWorker(ctx, deps, prepared.image, {
			live,
			onSignedIn: () => steps.next(3),
			input: workerInput(deps, prepared, "sync", p.interactive),
			session: deps.account.session(),
			folders: prepared.folders.map((f) => ({
				path: f.path,
				target: f.mount,
				readOnly: false,
			})),
			who: prepared.who,
			name: `neo-icloud-${ctx.id}`,
			signal,
		});
		copyMs += Math.max(0, deps.clock() - began);
		const code = out.error?.code;
		const wait = deps.retryMs[attempt];
		if (
			p.trigger !== "scheduled" ||
			(code !== "network" && code !== "apple_unavailable") ||
			wait === undefined
		)
			break;
		ctx.log(`Trying again in ${Math.round(wait / 60_000)} minutes`);
		// the page says so, with the time; the step of the failed try stays failed until the next one starts
		steps.fail();
		live.tracker.waiting(deps.clock() + wait);
		live.touch(true);
		// Apple asks the owner to confirm this sign-in too: the heads-up comes one minute before it, as for the first try
		const ahead = p.announce ? (deps.announce?.waitMs ?? 0) : 0;
		await sleep(Math.max(0, wait - ahead), signal);
		if (signal.aborted) break;
		if (p.announce) {
			const waited = await announceRun(ctx, deps, live);
			// nobody was told, so nothing took the minute: the try waits as long as it was meant to
			if (!waited && ahead > 0) await sleep(ahead, signal);
			if (signal.aborted) break;
		}
	}
	if (ctx.signal.aborted) throw new Error(ICLOUD_ERROR_TEXT.stopped);
	if (signal.aborted)
		throw new Error(
			"The copy took more than 48 hours. It goes on where it was at the next run.",
		);
	if (out.error) {
		const code: ICloudErrorCode = out.error.code;
		if (ICLOUD_SIGN_IN_CODES.has(code)) deps.account.needsSignIn(code);
		throw new Error(problemText(out.error));
	}
	if (out.exit !== 0 || !out.done || !out.totals)
		throw new Error(
			`The iCloud worker stopped without a result (exit ${out.exit}); the job log may say why`,
		);
	const totals = out.totals;
	const summary = cleanSummary(out.done.summary);
	deps.account.patch({ signIn: null });
	steps.done(2);
	steps.done(3);

	let toImmich: ICloudLastRun["immich"] = null;
	if (prepared.settings.immich) {
		steps.run(4);
		toImmich = await immich(ctx, deps, prepared, false, signal, live);
		if (toImmich.error) steps.fail();
		else steps.done(4);
	}
	const at = deps.clock();
	// what only this release knows goes under a key of its own: the stored run stays what the release before parses strictly
	deps.account.saveSaved(at, {
		durationMs: copyMs,
		...(summary ? { summary } : {}),
	});
	deps.account.patch({
		lastRun: {
			at,
			checked: totals.checked,
			downloaded: totals.downloaded,
			bytes: totals.bytes,
			skippedCount: totals.skipped,
			skipped: out.skipped,
			versionsBytes: out.done.versionsBytes ?? null,
			notes: knownNotes(out.done.notes ?? []),
			immich: toImmich,
		},
	});
	const notes = [
		totals.skipped > 0
			? `${totals.skipped} ${totals.skipped === 1 ? "item" : "items"} could not be saved`
			: null,
		toImmich?.error
			? `The archive is saved, but Immich was not updated: ${problemText(toImmich.error)}`
			: null,
	].filter((n) => n !== null);
	return {
		itemId: ICLOUD_ITEM_ID,
		runId: p.runId,
		bytesAdded: totals.bytes,
		note: notes.join(". ") || null,
	};
}

export const ICloudTestParams = z.strictObject({
	...Folders,
	immich: z.boolean(),
});

/** Signs in, looks at what was chosen and copies nothing. */
export function createICloudTestJob(getDeps: () => ICloudJobDeps) {
	return defineJob({
		kind: "icloud.test",
		params: ICloudTestParams,
		steps: (p) => [
			"Check the archive",
			"Prepare the worker",
			"Sign in to Apple",
			"Look around",
			...(p.immich ? ["Check Immich"] : []),
		],
		target: () => ICLOUD_ITEM_ID,
		readWritePaths: (p) => writableRoots(p),
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const steps = stepCursor((i, s) => ctx.step(i, s));
			try {
				return await test(ctx, getDeps(), steps);
			} catch (error) {
				steps.fail();
				throw error;
			}
		},
	});
}

async function test(
	ctx: JobContext<z.infer<typeof ICloudTestParams>>,
	deps: ICloudJobDeps,
	steps: Steps,
) {
	const found: ICloudTestResult = {
		at: deps.clock(),
		error: null,
		driveFolders: null,
		sharedLibrary: null,
		sharedAlbums: null,
		immich: null,
	};
	// what is saved for the page and read back later holds none of the run's secrets
	const secrets = [deps.account.settings()?.email ?? ""];
	const failed = (code: ICloudErrorCode, detail: string) => {
		deps.account.patch({
			lastTest: {
				...found,
				at: deps.clock(),
				error: { code, detail: cleanLine(detail, secrets, 300) },
			},
		});
	};
	let prepared: Prepared;
	try {
		prepared = await prepare(ctx, deps, steps);
	} catch (error) {
		if (error instanceof ICloudError) failed(error.code, error.message);
		else if (!ctx.signal.aborted)
			failed("internal", error instanceof Error ? error.message : "");
		throw error;
	}
	secrets.push(prepared.password);
	const live = createLive(ctx, deps, [
		prepared.settings.email,
		prepared.password,
	]);
	steps.run(2);
	const signal = AbortSignal.any([
		ctx.signal,
		AbortSignal.timeout(30 * 60_000),
	]);
	const out = await runWorker(ctx, deps, prepared.image, {
		live,
		onSignedIn: () => steps.next(3),
		input: workerInput(deps, prepared, "test", true),
		session: deps.account.session(),
		name: `neo-icloud-${ctx.id}`,
		signal,
	});
	if (ctx.signal.aborted) throw new Error(ICLOUD_ERROR_TEXT.stopped);
	if (out.signedIn) deps.account.patch({ signIn: null });
	const problem =
		out.error ??
		(out.exit !== 0 || !out.done
			? { code: "internal" as const, detail: `exit ${out.exit}` }
			: null);
	if (problem) {
		if (ICLOUD_SIGN_IN_CODES.has(problem.code))
			deps.account.needsSignIn(problem.code);
		failed(problem.code, problem.detail);
		throw new Error(problemText(problem));
	}
	found.driveFolders = out.driveFolders;
	found.sharedLibrary = out.probe?.sharedLibrary ?? null;
	found.sharedAlbums = out.probe?.sharedAlbums ?? null;
	steps.done(2);
	steps.done(3);

	if (prepared.settings.immich) {
		steps.run(4);
		const { error } = await immich(ctx, deps, prepared, true, signal, live);
		found.immich = { error };
		if (error) steps.fail();
		else steps.done(4);
	}
	deps.account.patch({ lastTest: { ...found, at: deps.clock() } });
	return { itemId: ICLOUD_ITEM_ID };
}

export const ICloudFolderParams = z.strictObject({
	...ICloudDestination.shape,
	root: NormalisedAbsolutePath,
	/** Also make its `Photos`, which Immich mounts. */
	photos: z.boolean(),
});

/** Makes an archive folder (and what lies above it) as neo; `/srv` is root's, so the unit may write only below `root`. */
export function createICloudFolderJob(getDeps: () => ICloudJobDeps) {
	return defineJob({
		kind: "icloud.folder",
		params: ICloudFolderParams,
		steps: () => ["Make the folder"],
		target: (p) => p.folder,
		readWritePaths: (p) => [p.root],
		async run(ctx) {
			const { share, folder, photos } = ctx.params;
			ctx.step(0, "running");
			const path = await makeFolder(getDeps().paths, { share, folder });
			if (photos)
				await mkdir(join(path, "Photos"), { recursive: true, mode: 0o750 });
			ctx.step(0, "done");
			return { path };
		},
	});
}

export const icloudSyncJob = createICloudSyncJob(envICloudJobDeps);
export const icloudTestJob = createICloudTestJob(envICloudJobDeps);
export const icloudFolderJob = createICloudFolderJob(envICloudJobDeps);
