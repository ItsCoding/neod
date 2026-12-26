/**
 * What a job says to the network that asks. A job is read through Activity, but it is about something in an app: where
 * that app is hidden the job says its kind and state and no more, and below full a job of a stack has none of the
 * stack's texts, which the stack's own pages give only with full access.
 */
import type { JobKind, JobView, Level } from "@neo/shared";
import type { AccessCtx } from "./enforce.js";
import { levelsOn } from "./enforce.js";
import type { AppId } from "./policy.js";

/** The apps a job is about: hidden where one of them is. Every kind is here, or the build fails. */
const APPS_OF_JOB: Record<JobKind, readonly [AppId, ...AppId[]]> = {
	"machine.create": ["machines"],
	"iso.upload": ["machines"],
	"iso.download": ["machines"],
	"disk.export": ["machines"],
	"machine.move": ["machines"],
	"machine.moveback": ["machines"],
	"vm.export.remove": ["machines"],
	"vm.backup": ["machines", "settings"],
	"vm.backup.verify": ["machines", "settings"],
	"vm.restore": ["machines", "settings"],
	"vm.backup.prune": ["machines", "settings"],
	"vm.backup.folder": ["machines", "settings"],
	"maintenance.vm.upgrade": ["machines", "settings"],
	"catalog.refresh": ["docker"],
	"catalog.folder": ["docker"],
	"stack.deploy": ["docker"],
	"stack.action": ["docker"],
	"stack.delete": ["docker"],
	"stack.apply": ["docker"],
	"image.pull": ["docker"],
	"image.update": ["docker"],
	"image.build": ["docker"],
	"app.archive": ["docker"],
	"volume.backup": ["docker", "settings"],
	"volume.restore": ["docker", "settings"],
	"dump.restore": ["docker", "settings"],
	"folder.backup": ["settings"],
	"folder.restore": ["settings"],
	"files.restore": ["settings"],
	"server.backup": ["settings"],
	"server.restore": ["settings"],
	"neo.backup": ["settings"],
	"neo.restore": ["settings"],
	"backup.maintain": ["settings"],
	"vuln.scan": ["settings"],
	"vuln.db.update": ["settings"],
	"vuln.image.check": ["settings"],
	"changelog.run": ["settings"],
	"autoupdate.run": ["settings"],
	"preboot.refresh": ["settings"],
	"system-move.erase": ["settings"],
	"icloud.sync": ["settings"],
	"icloud.test": ["settings"],
	"icloud.folder": ["settings"],
	"icloud.move": ["settings"],
	"takeout.folder": ["settings"],
	"takeout.survey": ["settings"],
	"takeout.import": ["settings"],
	"takeout.audit": ["settings"],
	"takeout.plan": ["settings"],
	"takeout.apply": ["settings"],
	"takeout.undo": ["settings"],
	"takeout.close": ["settings"],
	"takeout.duplicates": ["settings"],
	"takeout.move": ["settings"],
	"geoip.update": ["network"],
	"disk.scan": ["activity"],
	"media.scan": ["media"],
	"media.tv-version": ["media"],
	"media.tidy": ["media"],
	"memory.move": ["memory"],
};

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
	return APPS_OF_JOB[kind].find((app) => {
		const level: Level | undefined = levels?.[app];
		return level !== "view" && level !== "full";
	});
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
	const level = levelsOn(ctx.deps.db, ctx.network)?.[APPS_OF_JOB[view.kind][0]];
	if (level === "full" || !view.result || !WITH_STACK_TEXTS.has(view.kind))
		return view;
	const result = { ...view.result };
	for (const key of STACK_TEXTS) delete result[key];
	return { ...view, result };
}
