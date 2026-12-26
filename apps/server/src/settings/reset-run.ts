// The two calls of Reset settings: the list with what would change, and the reset itself. Nothing awaits between the
// recount of the changes and their writing, so what was shown is what happens.

import {
	NeoError,
	RESET_AREA_IDS,
	type ResetApplyInput,
	type ResetPreview,
	type ResetResult,
} from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { readDesktopPrefs } from "../desktop/prefs.js";
import { consumeConfirmation } from "../trpc.js";
import { planArea, RESET_AREAS } from "./reset.js";

export function previewReset(ctx: Context): ResetPreview {
	const { regional } = readDesktopPrefs(ctx.deps.db);
	return {
		areas: RESET_AREA_IDS.flatMap((id) => {
			const area = RESET_AREAS[id];
			const plan = planArea(ctx, id, regional);
			return plan
				? [
						{
							id,
							label: area.label,
							goesTo: area.goesTo(regional),
							ticked: area.ticked && !plan.unticked,
							lines: plan.lines,
							refusal: plan.refusal ?? null,
							...(plan.seen ? { seen: plan.seen } : {}),
						},
					]
				: [];
		}),
	};
}

/**
 * Full access to Settings (the access map) and the password or passkey of the panel's owner. All of the ticked areas are
 * written in one transaction with the audit entry, or nothing is.
 */
export function applyReset(
	ctx: Context,
	{ areas, shown, seen = [] }: ResetApplyInput,
): ResetResult {
	const { db } = ctx.deps;
	const { regional } = readDesktopPrefs(db);
	const picked = RESET_AREA_IDS.filter((id) => areas.includes(id));
	const plans = picked.map((id) => {
		const plan = planArea(ctx, id, regional);
		if (!plan)
			throw new NeoError("INVALID", "This server has no such settings.");
		return plan;
	});
	const changed = plans.flatMap((plan) => plan.lines.map((line) => line.text));
	const behind = plans.flatMap((plan) => (plan.seen ? [plan.seen] : []));
	if (JSON.stringify([changed, behind]) !== JSON.stringify([shown, seen])) {
		// A confirmation already given was for the old list: it is used up and the new list is confirmed again.
		try {
			consumeConfirmation(ctx);
		} catch {
			// none was given
		}
		throw new NeoError(
			"CONFLICT",
			// where only the digest differs the list reads as before: say what it is
			JSON.stringify(changed) === JSON.stringify(shown)
				? "The pinned apps changed meanwhile, though the list reads the same. Reset again if that is still wanted."
				: "Settings changed meanwhile. Look at the list again, then reset.",
		);
	}
	const refusal = plans.find((plan) => plan.refusal)?.refusal;
	if (refusal) throw new NeoError("FORBIDDEN", refusal);
	if (changed.length === 0)
		throw new NeoError(
			"INVALID",
			"Nothing to change: these settings are at their defaults.",
		);
	// after every check: a refused reset leaves the confirmation for the next try
	consumeConfirmation(ctx);
	const writes = plans.filter((plan) => plan.lines.length > 0);
	db.$client.transaction(() => {
		for (const plan of writes) plan.write();
		writeAudit(db, ctx.deps.clock(), {
			...auditActor(ctx),
			action: "settings.reset",
			target: picked.join(", "),
			detail: { changes: changed },
			ip: ctx.ip,
		});
	})();
	// all is stored: a part of neod that cannot be told now does not make the reset undone, nor keep the others waiting
	for (const plan of writes)
		try {
			plan.after?.();
		} catch (error) {
			ctx.services.failure?.("settings reset", error);
		}
	return { changed };
}
