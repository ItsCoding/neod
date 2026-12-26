/**
 * What a job says to the network that asks, and who may act on it. A job is read through Activity, but it is about something
 * in an app (`APPS_OF_JOB`): where that app is hidden the job says its kind and state and no more, below full a job of a stack
 * has none of the stack's texts, which the stack's own pages give only with full access, and cancelling a job takes full
 * access to its app.
 */
import {
	appsOfJob,
	type JobKind,
	type JobView,
	jobActRefusal,
	type Level,
	NeoError,
} from "@neo/shared";
import type { AccessCtx } from "./enforce.js";
import { levelsOn } from "./enforce.js";
import type { AppId } from "./policy.js";

/** The parts of a result that are a stack's texts, or say what stands in them. */
const STACK_TEXTS = ["overrideText", "riskKeys", "risks", "note"] as const;
const WITH_STACK_TEXTS: ReadonlySet<JobKind> = new Set([
	"stack.deploy",
	"stack.apply",
]);

/** The app of the job that is hidden from this network, if one is: what a refusal of its log names. */
export function hiddenAppOf(
	ctx: Pick<AccessCtx, "network" | "deps">,
	kind: JobKind,
): AppId | undefined {
	const levels = levelsOn(ctx.deps.db, ctx.network);
	return appsOfJob(kind).find((app) => {
		const level: Level | undefined = levels?.[app];
		return level !== "view" && level !== "full";
	});
}

/** Throws the refusal unless this network may act on a job of this kind. An unknown job (`undefined`) goes by Settings. */
export function assertJobActs(
	ctx: Pick<AccessCtx, "network" | "deps">,
	kind: JobKind | undefined,
): void {
	const refusal = jobActRefusal(
		kind,
		ctx.network,
		levelsOn(ctx.deps.db, ctx.network) ?? {},
	);
	if (refusal) throw new NeoError("FORBIDDEN", refusal);
}

/** The job as the network that asks may see it. */
export function jobShown(
	ctx: Pick<AccessCtx, "network" | "deps">,
	view: JobView,
): JobView {
	if (hiddenAppOf(ctx, view.kind))
		return {
			...view,
			progress: null,
			message: "",
			steps: [],
			target: null,
			result: null,
		};
	const level = levelsOn(ctx.deps.db, ctx.network)?.[appsOfJob(view.kind)[0]];
	if (level === "full" || !view.result || !WITH_STACK_TEXTS.has(view.kind))
		return view;
	const result = { ...view.result };
	for (const key of STACK_TEXTS) delete result[key];
	return { ...view, result };
}
