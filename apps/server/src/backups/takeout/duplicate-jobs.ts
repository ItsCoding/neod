import { NormalisedAbsolutePath, TAKEOUT_ITEM_ID } from "@neo/shared";
import { z } from "zod";
import { defineJob, type JobContext } from "../../jobs/service.js";
import {
	DuplicatesCheckResult,
	DuplicatesStackResult,
	DuplicatesUnstackResult,
} from "./events.js";
import {
	checkIndex,
	cursorOf,
	envTakeoutJobDeps,
	failureText,
	jobDirOf,
	MAX_RUN_MS,
	prepareImage,
	runWorker,
	STOP_SECONDS,
	type TakeoutJobDeps,
} from "./jobs.js";
import { createLive, Tracker } from "./live.js";
import { TakeoutError } from "./paths.js";
import { ended, immichTarget, inputs, stopped } from "./repair-jobs.js";
import { WhoParams } from "./who.js";

// `takeout.duplicates` (spec 10): what Immich says of the Takeout's files and of its own duplicates (`check`), and the stacks neo
// makes of the iCloud archive's exact duplicates (`stack`) and takes apart again (`unstack`). Immich only: the container has the key
// and Immich's network and no archive, like the repair's Immich step. It never deletes an asset and never writes a file.

const PlanId = z.string().regex(/^[0-9a-f]{20}$/);
const Path = NormalisedAbsolutePath;

export const TakeoutDuplicatesParams = z.strictObject({
	action: z.enum(["check", "stack", "unstack"]),
	/** Where Immich sees the copy's `Immich/` folder, and the iCloud archive's `Photos`: the same folders the repair uses. */
	archive: Path,
	icloud: Path,
	/** `stack`: the run's id; `unstack`: the run to take apart. */
	runId: PlanId.optional(),
	/** `stack`: when the groups the owner saw were made (the run refuses when the report was made again since). */
	builtAt: z.number().int().positive().optional(),
	...WhoParams,
});

const STEPS = ["Check", "Prepare the worker", "Ask Immich"];
const STAGES: Record<string, number> = { immich_check: 2, immich: 2 };

export function createTakeoutDuplicatesJob(getDeps: () => TakeoutJobDeps) {
	return defineJob({
		kind: "takeout.duplicates",
		params: TakeoutDuplicatesParams,
		steps: () => STEPS,
		target: () => TAKEOUT_ITEM_ID,
		// Immich only: nothing is written outside neo's own index
		readWritePaths: () => [],
		stopTimeoutSec: STOP_SECONDS,
		async run(ctx) {
			const deps = getDeps();
			const tracker = new Tracker(STEPS);
			const steps = cursorOf(ctx, tracker);
			try {
				return await duplicatesRun(ctx, deps, tracker, steps);
			} catch (error) {
				steps.fail();
				ctx.log(tracker.clean(failureText(error), 300));
				throw error;
			}
		},
	});
}

async function duplicatesRun(
	ctx: JobContext<z.infer<typeof TakeoutDuplicatesParams>>,
	deps: TakeoutJobDeps,
	tracker: Tracker,
	steps: ReturnType<typeof cursorOf>,
) {
	const p = ctx.params;
	steps.run(0);
	ctx.progress(null, "Check");
	// this unit may write no folder (`readWritePaths`), so it sees the copy read-only: EROFS says nothing here
	const { archiveId, archive, icloud } = await inputs(
		{ ...deps, paths: { ...deps.paths, sandboxed: true } },
		p.archive,
		p.icloud,
		false,
	);
	const immich = await immichTarget(ctx, deps, archive.path, icloud.path);
	if (!immich)
		throw new TakeoutError(
			"immich_auth",
			"Immich is not connected. Connect Immich first.",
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
	tracker.hide(immich.key);
	steps.next(2);
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(MAX_RUN_MS)]);
	const out = await runWorker(ctx, deps, image, {
		live,
		mode: "apply",
		input: {
			mode: "duplicates",
			action: p.action,
			now: deps.clock(),
			archiveId,
			runId: p.runId,
			builtAt: p.builtAt,
			immich: immich.spec,
			secrets: [immich.key],
		},
		network: { join: immich.joinNetwork },
		stages: STAGES,
		steps,
		name: `neo-takeout-${ctx.id}`,
		signal,
	});
	ended(ctx, signal, out);
	if (out.exit !== 0 || !out.done) throw stopped(out);
	if (!deps.mock) checkIndex(deps);
	steps.done(2);
	if (p.action === "check") {
		const found = DuplicatesCheckResult.safeParse(out.result);
		if (!found.success) throw stopped(out);
		return { have: found.data.have, other: found.data.other };
	}
	if (p.action === "stack") {
		const found = DuplicatesStackResult.safeParse(out.result);
		if (!found.success) throw stopped(out);
		return {
			stacked: found.data.stacked,
			groups: found.data.groups,
			undecided: found.data.undecided,
		};
	}
	const found = DuplicatesUnstackResult.safeParse(out.result);
	if (!found.success) throw stopped(out);
	// the stacks neo could take apart were; a damaged record leaves the run as it is (said by the page)
	if (found.data.journalDamaged) throw new TakeoutError("stack_record_damaged");
	// some it could not tell about: the run stays open for another try
	if (found.data.unknown > 0) throw new TakeoutError("stack_undecided");
	return { unstacked: found.data.unstacked, left: found.data.left };
}

export const takeoutDuplicatesJob =
	createTakeoutDuplicatesJob(envTakeoutJobDeps);
