import { BackupKeep } from "@neo/shared";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { backupNote, setting } from "../db/schema.js";

// The notes of single backups (`backup_note`). They live in neod's database only, so they come back with neod's own backup.
// Reading throws when the table cannot be read: a clean-up must not run then.

export interface BackupNoteValue {
	note: string | null;
	keep: BackupKeep;
}

/** The setting the migration writes: when the clean-up started to look at who started a backup. */
export const KEEP_SINCE_KEY = "backup.keep-since";

export class BackupNotes {
	constructor(private readonly db: Db) {}

	/** Every note, by the id of the run that made the backup. */
	all(): Map<string, BackupNoteValue> {
		return new Map(
			this.db
				.select()
				.from(backupNote)
				.all()
				.map((row) => {
					const keep = BackupKeep.safeParse(row.keep);
					// a choice this version does not know (after a roll back) keeps the backup
					return [
						row.runId,
						{ note: row.note, keep: keep.success ? keep.data : "forever" },
					];
				}),
		);
	}

	/** Stores one backup's note and choice; nothing of its own left: no row. */
	set(
		runId: string,
		itemId: string,
		value: BackupNoteValue,
		now: number,
	): void {
		const note = value.note?.trim() || null;
		if (note === null && value.keep === "auto") {
			this.remove([runId]);
			return;
		}
		const set = { itemId, note, keep: value.keep, updatedAt: now };
		this.db
			.insert(backupNote)
			.values({ runId, ...set })
			.onConflictDoUpdate({ target: backupNote.runId, set })
			.run();
	}

	/** A backup that is gone takes its note with it. */
	remove(runIds: string[]): void {
		if (runIds.length === 0) return;
		this.db.delete(backupNote).where(inArray(backupNote.runId, runIds)).run();
	}

	removeOfItem(itemId: string): void {
		this.db.delete(backupNote).where(eq(backupNote.itemId, itemId)).run();
	}

	/** Backups from before this moment were made under the old rule. Not known: all of them. */
	since(): number {
		const value = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, KEEP_SINCE_KEY))
			.get()?.value;
		return typeof value === "number" ? value : Number.MAX_SAFE_INTEGER;
	}
}
