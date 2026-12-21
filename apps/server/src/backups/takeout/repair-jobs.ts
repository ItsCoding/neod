import { join } from "node:path";
import {
	type ICloudErrorCode,
	NormalisedAbsolutePath,
	TAKEOUT_ERROR_TEXT,
	TAKEOUT_ITEM_ID,
	TakeoutErrorCode,
	TakeoutPlanOptions,
} from "@neo/shared";
import { z } from "zod";
import { defineJob, type JobContext } from "../../jobs/service.js";
import { immichEndpoint } from "../icloud/immich.js";
import { ICloudError } from "../icloud/paths.js";
import { hostZone } from "../time.js";
import {
	ApplyFilesResult,
	CloseResult,
	ImmichApplyResult,
	ImmichUndoResult,
	PlanRunResult,
	UndoFilesResult,
} from "./events.js";
import {
	checkIndex,
	copiedDuring,
	cursorOf,
	envTakeoutJobDeps,
	failureText,
	icloudInput,
	jobDirOf,
	MAX_RUN_MS,
	prepareImage,
	runWorker,
	STOP_SECONDS,
	type TakeoutJobDeps,
	textOf,
	type WorkerResult,
} from "./jobs.js";
import { createLive, Tracker } from "./live.js";
import {
	archiveDisk,
	checkArchive,
	overlapRefused,
	recheck,
	TakeoutError,
} from "./paths.js";
import { WhoParams } from "./who.js";

// The repair jobs (spec 9): the preview (`takeout.plan`), the repair itself (`takeout.apply`) and taking it back
// (`takeout.undo`). A repair writes only files neo owns: XMP sidecars and `.neo/overrides.json` in the iCloud archive, links or
// copies in the copy's `Immich/` folder, and neo's own index and journals; never an original. Two containers of the one image do
// it, so that nothing that can write an archive has the network, and nothing that has Immich's key can write an archive:
//   the file container: both archives writable, no network, no key;
//   the Immich container: the key and Immich's network, no archive at all (what it does is in the index).

const Path = NormalisedAbsolutePath;
const PlanId = z.string().regex(/^[0-9a-f]{20}$/);

export const TakeoutPlanParams = z.strictObject({
	archive: Path,
	icloud: Path,
	options: TakeoutPlanOptions,
	...WhoParams,
});

/** `archive` and `icloud` are the folders both written (a folder backup waits for them: `takeoutWriting`); `root`s are the units' write paths. */
export const TakeoutApplyParams = z.strictObject({
	archive: Path,
	icloud: Path,
	/** The share's mount or `/srv/takeout`; null for a copy in the home folder (the unit writes nothing there). */
	root: Path.nullable(),
	icloudRoot: Path,
	planId: PlanId,
	digest: z.string().regex(/^[0-9a-f]{64}$/),
	/** The apply to go on with (a stopped or failed one), or the id of a new one. */
	applyId: PlanId,
	first20: z.boolean(),
	/** Only ask Immich again about the photos this repair has pending: no file is written, no new repair is made. */
	recheck: z.boolean().default(false),
	/** What the disk of a copy in the home folder keeps free (the server looked; a unit cannot). */
	reserveBytes: z.number().int().nonnegative().optional(),
	...WhoParams,
});

export const TakeoutUndoParams = z.strictObject({
	archive: Path,
	icloud: Path,
	root: Path.nullable(),
	icloudRoot: Path,
	planId: PlanId,
	applyId: PlanId,
	/** Finish a repair that waits for Immich without it (what neo set in Immich stays). */
	withoutImmich: z.boolean().default(false),
	...WhoParams,
});

/** Closing a damaged repair changes one row of neo's own index: no archive is named, mounted or written. */
export const TakeoutCloseParams = z.strictObject({
	applyId: PlanId,
	...WhoParams,
});

const PLAN_STAGES: Record<string, number> = { plan: 2 };
const FILE_STAGES: Record<string, number> = { files: 2, undo: 2 };
const APPLY_STAGES: Record<string, number> = {
	...FILE_STAGES,
	immich_check: 3,
	immich: 3,
	check: 4,
};

const PLAN_STEPS = ["Check", "Prepare the worker", "Make the preview"];
const APPLY_STEPS = [
	"Check",
	"Prepare the worker",
	"Write the files",
	"Update Immich",
	"Check Immich",
];
const UNDO_STEPS = [
	"Check",
	"Prepare the worker",
	"Restore the files",
	"Update Immich",
];

/**
 * The iCloud archive must be a finished copy: not being copied, and (`strict`, for a preview and a repair) its last photo run
 * ended well (m-5). Taking a repair back does not need the second.
 */
export function assertICloudSettled(
	copy: { running: boolean; unfinished?: boolean } | undefined,
	strict = true,
): void {
	if (copy?.running) throw new TakeoutError("icloud_busy");
	if (strict && copy?.unfinished)
		throw new TakeoutError(
			"report_unusable",
			`${TAKEOUT_ERROR_TEXT.report_unusable} The last iCloud copy did not end well, so its photo list may be old: copy iCloud again first.`,
		);
}

/** Everything the three jobs check before the worker starts: the folders are the ones neo looked at, and iCloud is settled. */
export async function inputs(
	deps: TakeoutJobDeps,
	archivePath: string,
	icloudPath: string,
	strict = true,
) {
	const settings = deps.store.settings();
	if (!settings?.archiveId)
		throw new TakeoutError("internal", "Import the photos first");
	const archive = await recheck(
		deps.paths,
		settings.archive,
		archivePath,
		() => checkArchive(deps.paths, settings.archive, settings.archiveId),
		"The folder of the copy was changed; start again",
	);
	const icloud = await icloudInput(deps);
	if (!icloud)
		throw new TakeoutError(
			"report_unusable",
			`${TAKEOUT_ERROR_TEXT.report_unusable} The iCloud archive is not reachable.`,
		);
	if (icloud.path !== icloudPath)
		throw new Error("The iCloud archive was changed; start again");
	if (overlapRefused([archive.path, icloud.path]) !== null)
		throw new TakeoutError("overlap");
	assertICloudSettled(deps.icloudCopy?.(), strict);
	return { settings, archiveId: settings.archiveId, archive, icloud };
}

export function ended(
	ctx: JobContext<unknown>,
	signal: AbortSignal,
	out: WorkerResult,
): void {
	if (ctx.signal.aborted) throw new Error(TAKEOUT_ERROR_TEXT.stopped);
	if (signal.aborted)
		throw new Error(
			"The repair took more than 48 hours. Start it again to go on.",
		);
	if (out.error)
		throw new TakeoutError(
			out.error.code,
			textOf(out.error.code, out.error.detail),
		);
}

export const stopped = (out: WorkerResult) =>
	new Error(
		`The worker stopped without a result (exit ${out.exit}); the job log may say why`,
	);

/** The code of an iCloud error as Google Photos knows it: the Immich ones are the same words. */
function immichCode(code: ICloudErrorCode): TakeoutErrorCode {
	const known = TakeoutErrorCode.safeParse(code);
	return known.success && code.startsWith("immich_")
		? known.data
		: "immich_failed";
}

/**
 * The Immich the iCloud item is connected to (D14), as the worker reaches it. Null: iCloud has none, the repair is files only.
 * `googlePath` is the copy's `Immich/` folder as Immich sees it, null when Immich cannot see it.
 */
export async function immichTarget(
	ctx: JobContext<unknown>,
	deps: TakeoutJobDeps,
	archivePath: string,
	icloudPath: string,
) {
	const wanted = deps.immich?.() ?? null;
	if (!wanted) return null;
	if (wanted.key === null)
		throw new TakeoutError(
			"immich_auth",
			wanted.source === "takeout"
				? "The saved Immich API key cannot be read; connect Immich again in the Repair tab"
				: "The saved Immich API key cannot be read; enter it again in the iCloud settings",
		);
	const containers = await ctx.host.docker.containers({ all: true });
	try {
		const endpoint = immichEndpoint(
			containers,
			wanted.chosen,
			join(icloudPath, "Photos"),
		);
		let googlePath: string | null = null;
		try {
			googlePath = immichEndpoint(
				containers,
				wanted.chosen,
				join(archivePath, "Immich"),
			).importPath;
		} catch (error) {
			// the copy's folder is not one of the container's volumes: only the photos that Google alone has need it
			if (!(error instanceof ICloudError)) throw error;
		}
		return {
			key: wanted.key,
			joinNetwork: endpoint.joinNetwork,
			spec: {
				url: endpoint.url,
				key: wanted.key,
				library: wanted.chosen.library,
				path: endpoint.importPath,
				googlePath,
			},
		};
	} catch (error) {
		if (error instanceof ICloudError)
			throw new TakeoutError(immichCode(error.code), error.message);
		throw error;
	}
}

// ---- takeout.plan ----

export function createTakeoutPlanJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.plan",
		params: TakeoutPlanParams,
		steps: () => PLAN_STEPS,
		target: () => TAKEOUT_ITEM_ID,
		// the preview is made into neo's own index: nothing else is written
		readWritePaths: () => [],
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const deps = getDeps();
			const tracker = new Tracker(PLAN_STEPS);
			const steps = cursorOf(ctx, tracker);
			try {
				return await planRun(ctx, deps, tracker, steps);
			} catch (error) {
				steps.fail();
				throw error;
			}
		},
	});
}

async function planRun(
	ctx: JobContext<z.infer<typeof TakeoutPlanParams>>,
	deps: TakeoutJobDeps,
	tracker: Tracker,
	steps: ReturnType<typeof cursorOf>,
) {
	steps.run(0);
	ctx.progress(null, "Check");
	// this unit may write no folder (`readWritePaths`), so it sees the copy read-only: EROFS says nothing here
	const { archiveId, icloud } = await inputs(
		{ ...deps, paths: { ...deps.paths, sandboxed: true } },
		ctx.params.archive,
		ctx.params.icloud,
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
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(MAX_RUN_MS)]);
	const out = await runWorker(ctx, deps, image, {
		live,
		mode: "plan",
		input: {
			mode: "plan",
			now: deps.clock(),
			zone: deps.zone?.() ?? hostZone(),
			archiveId,
			icloud: icloud.spec,
			options: ctx.params.options,
		},
		icloud: icloud.path,
		stages: PLAN_STAGES,
		steps,
		name: `neo-takeout-${ctx.id}`,
		signal,
	});
	ended(ctx, signal, out);
	const found = PlanRunResult.safeParse(out.result);
	if (out.exit !== 0 || !out.done || !found.success) throw stopped(out);
	if (!deps.mock) checkIndex(deps);
	steps.done(2);
	return { rows: found.data.rows, seconds: found.data.seconds };
}

// ---- takeout.apply ----

export function createTakeoutApplyJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.apply",
		params: TakeoutApplyParams,
		steps: () => APPLY_STEPS,
		target: () => TAKEOUT_ITEM_ID,
		readWritePaths: (p) =>
			p.root === null ? [p.icloudRoot] : [p.root, p.icloudRoot],
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const deps = getDeps();
			const tracker = new Tracker(APPLY_STEPS);
			const steps = cursorOf(ctx, tracker);
			try {
				return await applyRun(ctx, deps, tracker, steps);
			} catch (error) {
				steps.fail();
				ctx.log(tracker.clean(failureText(error), 300));
				throw error;
			}
		},
	});
}

async function applyRun(
	ctx: JobContext<z.infer<typeof TakeoutApplyParams>>,
	deps: TakeoutJobDeps,
	tracker: Tracker,
	steps: ReturnType<typeof cursorOf>,
) {
	const p = ctx.params;
	steps.run(0);
	ctx.progress(null, "Check");
	const { settings, archiveId, archive, icloud } = await inputs(
		deps,
		p.archive,
		p.icloud,
		!p.recheck,
	);
	const disk = await archiveDisk(deps.paths, settings.archive, archive.path);
	// a unit cannot look at the disk of a copy in the home folder: the server did, and said what it keeps free
	const reserveBytes = disk?.reserveBytes ?? p.reserveBytes ?? 0;
	// the Immich part is looked at before anything is written: a repair that cannot finish says so first
	const immich = await immichTarget(ctx, deps, archive.path, icloud.path);
	if (p.recheck && !immich)
		throw new TakeoutError(
			"internal",
			"Immich is not connected, so there is nothing to ask. Connect Immich first.",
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
	if (immich) tracker.hide(immich.key);
	steps.next(2);
	const started = deps.clock();
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(MAX_RUN_MS)]);
	// a check again asks Immich about what the repair had pending: no file is written and no repair is made
	let done: ApplyFilesResult | null = null;
	if (!p.recheck) {
		const copyBefore = deps.icloudCopy?.() ?? null;
		const files = await runWorker(ctx, deps, image, {
			live,
			mode: "apply",
			input: {
				mode: "apply-files",
				now: started,
				archiveId,
				planId: p.planId,
				digest: p.digest,
				applyId: p.applyId,
				first20: p.first20,
				// without Immich nothing follows the files: the repair ends whole
				final: immich === null,
				icloud: icloud.spec,
				archive: {
					id: archiveId,
					requireShare: settings.archive.share !== null,
					reserveBytes,
					ino: archive.ino,
					dev: archive.dev,
				},
			},
			archive: archive.path,
			icloud: icloud.path,
			icloudReadOnly: false,
			stages: APPLY_STAGES,
			steps,
			name: `neo-takeout-${ctx.id}`,
			signal,
		});
		ended(ctx, signal, files);
		const wrote = ApplyFilesResult.safeParse(files.result);
		if (files.exit !== 0 || !files.done || !wrote.success) throw stopped(files);
		done = wrote.data;
		// iCloud was copied while the repair wrote: it is not (the driver refuses), but a run that began and ended in between is said
		if (copiedDuring(deps, copyBefore, started))
			ctx.log(
				"iCloud was copied while the files were written; look again before the next repair",
			);
		deps.store.patch({ appliedAt: deps.clock() });
	}

	let pending = 0;
	if (immich) {
		const out = await runWorker(ctx, deps, image, {
			live,
			mode: "apply",
			input: {
				mode: "immich",
				now: deps.clock(),
				archiveId,
				planId: p.planId,
				applyId: p.applyId,
				immich: immich.spec,
				secrets: [immich.key],
			},
			network: { join: immich.joinNetwork },
			stages: APPLY_STAGES,
			steps,
			name: `neo-takeout-${ctx.id}-immich`,
			signal,
		});
		ended(ctx, signal, out);
		const result = ImmichApplyResult.safeParse(out.result);
		if (out.exit !== 0 || !out.done || !result.success) throw stopped(out);
		pending = result.data.pending;
		steps.done(4);
	} else {
		steps.done(2);
	}
	if (!deps.mock) checkIndex(deps);
	const previous = deps.store.state().repairPending;
	deps.store.patch({
		repairPending:
			pending > 0
				? { count: pending, since: previous?.since ?? deps.clock() }
				: null,
	});
	return {
		written: done?.written ?? 0,
		links: done?.links ?? 0,
		copies: done?.copies ?? 0,
		pending,
	};
}

// ---- takeout.undo ----

export function createTakeoutUndoJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.undo",
		params: TakeoutUndoParams,
		steps: () => UNDO_STEPS,
		target: () => TAKEOUT_ITEM_ID,
		readWritePaths: (p) =>
			p.root === null ? [p.icloudRoot] : [p.root, p.icloudRoot],
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const deps = getDeps();
			const tracker = new Tracker(UNDO_STEPS);
			const steps = cursorOf(ctx, tracker);
			try {
				return await undoRun(ctx, deps, tracker, steps);
			} catch (error) {
				steps.fail();
				ctx.log(tracker.clean(failureText(error), 300));
				throw error;
			}
		},
	});
}

async function undoRun(
	ctx: JobContext<z.infer<typeof TakeoutUndoParams>>,
	deps: TakeoutJobDeps,
	tracker: Tracker,
	steps: ReturnType<typeof cursorOf>,
) {
	const p = ctx.params;
	steps.run(0);
	ctx.progress(null, "Check");
	const { settings, archiveId, archive, icloud } = await inputs(
		deps,
		p.archive,
		p.icloud,
		false,
	);
	const immich = p.withoutImmich
		? null
		: await immichTarget(ctx, deps, archive.path, icloud.path);
	steps.next(1);
	ctx.progress(null, "Prepare the worker");
	const image = await prepareImage(ctx, deps);
	const live = createLive(
		jobDirOf(ctx),
		tracker,
		deps.clock,
		(percent, message) => ctx.progress(percent, message),
	);
	if (immich) tracker.hide(immich.key);
	steps.next(2);
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(MAX_RUN_MS)]);
	const files = await runWorker(ctx, deps, image, {
		live,
		mode: "undo",
		input: {
			mode: "undo-files",
			now: deps.clock(),
			archiveId,
			planId: p.planId,
			applyId: p.applyId,
			// with Immich the repair is marked undone after Immich took its part back
			markUndone: immich === null,
			ignoreImmich: p.withoutImmich,
			icloud: icloud.spec,
			archive: {
				id: archiveId,
				requireShare: settings.archive.share !== null,
				reserveBytes: 0,
				ino: archive.ino,
				dev: archive.dev,
			},
		},
		archive: archive.path,
		icloud: icloud.path,
		icloudReadOnly: false,
		stages: FILE_STAGES,
		steps,
		name: `neo-takeout-${ctx.id}`,
		signal,
	});
	ended(ctx, signal, files);

	const done = UndoFilesResult.safeParse(files.result);
	if (files.exit !== 0 || !files.done || !done.success) throw stopped(files);
	// A log that is damaged (or has entries that are not neo's) lost records of what the repair changed: what could be read is taken
	// back, but the repair is not undone, and the owner is told (it would show as undone while its changes are still there).
	let incomplete = done.data.journalDamaged || done.data.damaged > 0;
	let immichLeft = 0;
	if (immich) {
		const out = await runWorker(ctx, deps, image, {
			live,
			mode: "undo",
			input: {
				mode: "immich-undo",
				now: deps.clock(),
				archiveId,
				planId: p.planId,
				applyId: p.applyId,
				immich: immich.spec,
				secrets: [immich.key],
			},
			network: { join: immich.joinNetwork },
			stages: { immich_check: 3, immich: 3 },
			steps,
			name: `neo-takeout-${ctx.id}-immich`,
			signal,
		});
		ended(ctx, signal, out);
		const result = ImmichUndoResult.safeParse(out.result);
		if (out.exit !== 0 || !out.done || !result.success) throw stopped(out);
		immichLeft = result.data.left;
		incomplete ||= result.data.journalDamaged;
		steps.done(3);
	} else {
		steps.done(2);
	}
	if (!deps.mock) checkIndex(deps);
	if (incomplete) throw new TakeoutError("journal_damaged");
	// Without an Immich connection the files are taken back and the repair waits (`undoing`): Immich still holds what neo set there
	if (done.data.immichPending) throw new TakeoutError("immich_pending");
	deps.store.patch({ repairPending: null });
	return {
		restored: done.data.restored + done.data.restored_overrides,
		left: done.data.left + immichLeft,
	};
}

// ---- takeout.close ----

const CLOSE_STEPS = ["Check", "Prepare the worker", "Close the repair"];

export function createTakeoutCloseJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.close",
		params: TakeoutCloseParams,
		steps: () => CLOSE_STEPS,
		target: () => TAKEOUT_ITEM_ID,
		// the index only: no archive is written
		readWritePaths: () => [],
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const deps = getDeps();
			const tracker = new Tracker(CLOSE_STEPS);
			const steps = cursorOf(ctx, tracker);
			try {
				steps.run(0);
				ctx.progress(null, "Check");
				const archiveId = deps.store.settings()?.archiveId;
				if (!archiveId)
					throw new TakeoutError("internal", "Import the photos first");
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
				const signal = AbortSignal.any([
					ctx.signal,
					AbortSignal.timeout(MAX_RUN_MS),
				]);
				const out = await runWorker(ctx, deps, image, {
					live,
					mode: "close",
					input: {
						mode: "close",
						now: deps.clock(),
						archiveId,
						applyId: ctx.params.applyId,
					},
					stages: {},
					steps,
					name: `neo-takeout-${ctx.id}`,
					signal,
				});
				ended(ctx, signal, out);
				const result = CloseResult.safeParse(out.result);
				if (out.exit !== 0 || !out.done || !result.success) throw stopped(out);
				if (!deps.mock) checkIndex(deps);
				steps.done(2);
				return { closed: result.data.closed };
			} catch (error) {
				steps.fail();
				ctx.log(tracker.clean(failureText(error), 300));
				throw error;
			}
		},
	});
}

export const takeoutPlanJob = createTakeoutPlanJob(envTakeoutJobDeps);
export const takeoutApplyJob = createTakeoutApplyJob(envTakeoutJobDeps);
export const takeoutUndoJob = createTakeoutUndoJob(envTakeoutJobDeps);
export const takeoutCloseJob = createTakeoutCloseJob(envTakeoutJobDeps);
