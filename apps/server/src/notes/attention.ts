import type { AttentionItem } from "@neo/shared";
import type { Db } from "../db/open.js";
import { createReserved } from "../memory/pages/reserved.js";
import type { BackupWriter } from "./backup.js";

// Home's item for a Notes backup that does not get through. The status line in Notes says it at once; Home only when it
// lasts, and the item goes by itself with the first run that works.

/**
 * A NAS that sleeps answers within a minute, and one that restarts or updates is back within 10 to 15 minutes. By 30 the
 * backup has tried about ten times (it waits at most 5 minutes between tries), so something is wrong.
 */
export const NOTES_FAILING_AFTER_MS = 30 * 60_000;

export function notesBackupAttention(
	backup: Pick<BackupWriter, "status" | "failingSince">,
	now: number,
	db?: Db,
): AttentionItem[] {
	const since = backup.failingSince();
	const told = backup.status().lastError;
	if (since === null || told === null || now - since < NOTES_FAILING_AFTER_MS)
		return [];
	// Home's items are also what a token's `attention_list` answers: they never name a page of Memory.
	const reason = db ? createReserved(db).mask(told) : told;
	const detail = `${reason.replace(/\.$/, "")}. The pages are safe in neod; their backup copies are behind.`;
	return [
		{
			id: "notes-backup-failed",
			level: "error",
			title: "The backup of Notes is failing",
			detail: detail.slice(0, 1000),
			href: "/notes",
		},
	];
}
