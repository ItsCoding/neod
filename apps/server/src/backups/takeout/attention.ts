import type { AttentionItem } from "@neo/shared";
import type { TakeoutStore } from "./store.js";

// What the Google Photos import asks of the owner, from what neo remembers of it. Counts and reasons only: no name from a
// Takeout is ever in an attention item (the Home screen is read by API tokens and the Assistant too).

const HREF = "/backups/photos-import";
const clip = (text: string, max: number) =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

export interface TakeoutAttentionSources {
	/** When the iCloud archive's last copy ended; null when iCloud was never copied or is not connected. */
	icloudLastRunAt?: () => number | null;
	/** The time now (default: the system's). */
	now?: () => number;
}

/** Immich reads sidecars in its own time; a day without the new dates is something to look at. */
const PENDING_AFTER_MS = 24 * 3_600_000;

export function takeoutAttention(
	store: TakeoutStore,
	sources: TakeoutAttentionSources = {},
): AttentionItem[] {
	const { settings, survey, lastImport, audit, appliedAt, repairPending } =
		store.state();
	if (!settings) return [];
	const out: AttentionItem[] = [];
	if (lastImport?.error)
		out.push({
			id: "takeout-import-failed",
			level: "error",
			title: "The Google Photos import stopped",
			detail: clip(
				`${lastImport.error.detail} What was copied before is kept; the next import goes on.`,
				500,
			),
			href: HREF,
		});
	const gaps = (survey?.missingParts ?? 0) + (survey?.damagedParts ?? 0);
	if (gaps > 0)
		out.push({
			id: "takeout-parts",
			level: "warn",
			title: "A Takeout part is missing or damaged",
			detail: `${gaps} ${gaps === 1 ? "part is" : "parts are"} missing, incomplete or damaged. Download ${gaps === 1 ? "it" : "them"} again into the same folder, then look at the folder again.`,
			href: HREF,
		});
	// Only after a repair was applied (it would nag before): the photos report is older than the iCloud archive now
	const copied = sources.icloudLastRunAt?.() ?? null;
	if (appliedAt !== null && audit && copied !== null && copied > audit.at)
		out.push({
			id: "takeout-report-stale",
			level: "warn",
			title: "The iCloud archive changed since the photos report",
			detail:
				"iCloud was copied again after the report was made. Look again, so that the next repair is made from what the archive holds now.",
			href: HREF,
		});
	if (
		repairPending &&
		(sources.now?.() ?? Date.now()) - repairPending.since >= PENDING_AFTER_MS
	)
		out.push({
			id: "takeout-immich-pending",
			level: "warn",
			title: "Immich has not shown all the repaired dates",
			detail: `${repairPending.count} ${repairPending.count === 1 ? "photo does" : "photos do"} not show the new date in Immich yet, a day after the repair. Use "Check Immich again" on the repair to ask again, or refresh the metadata in Immich's job list.`,
			href: HREF,
		});
	return out;
}
