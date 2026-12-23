import type { RiskCode, StackApplyResult, StackPlanSummary } from "@neo/shared";
import type { Db } from "../db/open.js";
import { finishRevision, type RevisionOutcome } from "./revisions.js";
import { StackStore } from "./store.js";

/** How a deploy ended, as the revision wants to hear it. */
export type SettleOutcome =
	| { result: StackApplyResult; plan: StackPlanSummary }
	| {
			needsApproval: {
				note: string;
				risks: RiskCode[];
				riskKeys: string[];
				commit: string | null;
			};
	  }
	| { failed: string; cancelled: boolean };

/** The revision row of an outcome. */
export function outcomeOf(outcome: SettleOutcome): RevisionOutcome {
	if ("failed" in outcome)
		return {
			result: outcome.cancelled ? "cancelled" : "failed",
			note: outcome.failed,
		};
	if ("needsApproval" in outcome)
		return {
			result: "needs-approval",
			risks: outcome.needsApproval.risks,
			riskKeys: outcome.needsApproval.riskKeys,
			note: outcome.needsApproval.note,
			commit: outcome.needsApproval.commit,
		};
	const { result, plan } = outcome;
	return {
		result: "succeeded",
		images: result.images,
		risks: plan.risks,
		riskKeys: plan.riskKeys,
		overrideText: plan.overrideText,
		commit: plan.commit,
		durationMs: result.durationMs,
		note: result.note,
		// the files the snapshot saved (the revision has them already; this is for a settle that only has the result)
		...(result.filesCommit !== null
			? {
					filesCommit: result.filesCommit,
					filesChanged: result.filesChanged,
					filesNote: null,
				}
			: result.filesNote !== null
				? { filesNote: result.filesNote }
				: {}),
	};
}

/**
 * Ends the revision of a deploy: the one place where plan's and apply's answers reach the database. Idempotent by the
 * revision: one that is not `running` any more keeps its result, so a second settle (the job's, then the server's) changes
 * nothing. Returns whether this call settled it.
 */
export function settleDeploy(
	db: Db,
	ref: { stackId: string; rev: number },
	outcome: SettleOutcome,
	now: number,
): boolean {
	const store = new StackStore(db);
	const row = store.byId(ref.stackId);
	if (!row) return false;
	return finishRevision(store, row, ref.rev, outcomeOf(outcome), now);
}
