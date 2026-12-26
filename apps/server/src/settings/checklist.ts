import {
	CHECKLIST_IDS,
	type ChecklistChange,
	type ChecklistState,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "setup.checklist";

/** What the owner said about the list; anything stored that is not understood reads as nothing said. */
export function readChecklist(db: Db): ChecklistState {
	const stored = db.select().from(setting).where(eq(setting.key, KEY)).get()
		?.value as { skipped?: unknown; hidden?: unknown } | undefined;
	const skipped = Array.isArray(stored?.skipped) ? stored.skipped : [];
	return {
		skipped: CHECKLIST_IDS.filter((id) => skipped.includes(id)),
		hidden: stored?.hidden === true,
	};
}

export function changeChecklist(
	db: Db,
	change: ChecklistChange,
	now: number,
): ChecklistState {
	const state = readChecklist(db);
	const skipped = new Set(state.skipped);
	if ("skip" in change) skipped.add(change.skip);
	if ("unskip" in change) skipped.delete(change.unskip);
	const value: ChecklistState =
		"restart" in change
			? { skipped: [], hidden: false }
			: {
					skipped: CHECKLIST_IDS.filter((id) => skipped.has(id)),
					hidden: state.hidden || "hide" in change,
				};
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
	return value;
}
