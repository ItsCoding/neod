import { z } from "zod";
import type { AutoUpdateService } from "../../autoupdate/service.js";
import { defineJob, type JobContext } from "../service.js";

export const AutoUpdateRunParams = z.strictObject({
	itemId: z.string().uuid(),
	runId: z.string().uuid(),
});
export type AutoUpdateRunParams = z.infer<typeof AutoUpdateRunParams>;

export interface AutoUpdateRunDeps {
	service: Pick<AutoUpdateService, "execute">;
	/** The display name of an item, for the job list. */
	itemName: (itemId: string) => string | null;
	/** An audit row: names and ids only. */
	audit: (action: string, target: string, runId: string) => void;
}

/**
 * One run of auto-update on one item (spec 3.2). The pipeline of the item's kind does the work; this job gives it the job log,
 * cancellation and the audit trail. It runs inside the server: the pipelines use its services.
 */
export function createAutoUpdateRunJob(getDeps: () => AutoUpdateRunDeps) {
	return defineJob({
		kind: "autoupdate.run",
		params: AutoUpdateRunParams,
		inProcess: true,
		steps: () => ["Run"],
		target: (p) => getDeps().itemName(p.itemId),
		run: async (ctx: JobContext<AutoUpdateRunParams>) => {
			const deps = getDeps();
			ctx.step(0, "running");
			const result = await deps.service.execute(
				ctx.params.itemId,
				ctx.params.runId,
				ctx as JobContext<unknown>,
			);
			deps.audit(
				`autoupdate.run ${result.outcome}`,
				deps.itemName(ctx.params.itemId) ?? ctx.params.itemId,
				ctx.params.runId,
			);
			if (result.outcome === "failed") {
				ctx.step(0, "failed");
				throw new Error(result.summary || "The update failed");
			}
			ctx.step(0, "done");
			return { outcome: result.outcome, summary: result.summary };
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers the same kind again with its service (`autoupdate/wiring.ts`). */
export const autoUpdateRunJob = createAutoUpdateRunJob(() => {
	throw new Error(
		"auto-update runs inside neo-server, with its service wired in",
	);
});
