import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BackupKeep } from "@neo/shared";
import Database from "better-sqlite3";
import { and, between, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { backupNote, neoUpdate, setting } from "../db/schema.js";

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

/**
 * Brings the notes and choices of a database that was replaced (a restore in place, a rollback with the database copy) into this
 * one: missing ones come over, and one that was changed later than ours wins. Throws when the copy cannot be read, and changes
 * nothing then. False: the copy is of a version without notes.
 */
export function mergeNotesFrom(db: Db, copy: string): boolean {
	const old = new Database(copy, { readonly: true, fileMustExist: true });
	let rows: unknown[][];
	try {
		if (
			!old
				.prepare("select 1 from sqlite_master where name = 'backup_note'")
				.get()
		)
			return false;
		rows = old
			.prepare(
				"select run_id, item_id, note, keep, updated_at from backup_note",
			)
			.raw()
			.all() as unknown[][];
	} finally {
		old.close();
	}
	const put = db.$client.prepare(
		`insert into backup_note (run_id, item_id, note, keep, updated_at) values (?, ?, ?, ?, ?)
		on conflict(run_id) do update set note = excluded.note, keep = excluded.keep, updated_at = excluded.updated_at
		where excluded.updated_at > backup_note.updated_at`,
	);
	db.$client.transaction(() => {
		for (const row of rows) put.run(...row);
	})();
	return true;
}

/**
 * Beside the copies: the file time of the newest one whose notes were taken over. Not in the database, which a restore or a
 * rollback replaces: what the owner removed afterwards would come back.
 */
const MERGED_FILE = "notes-merged";

/** Whether this database still holds the rollback the copy was made for: then it was never replaced. */
function neverReplaced(db: Db, copyAt: number): boolean {
	return (
		db
			.select({ id: neoUpdate.id })
			.from(neoUpdate)
			.where(
				and(
					eq(neoUpdate.kind, "rollback"),
					// the copy is made right after the row
					between(neoUpdate.startedAt, copyAt - 10 * 60_000, copyAt + 60_000),
				),
			)
			.get() !== undefined
	);
}

/**
 * At the start of neod: after a rollback with the database copy, `pre-rollback-<version>.db` holds what was replaced. Its notes
 * are taken over once (one the owner removes afterwards stays removed).
 */
export function mergeRollbackNotes(
	db: Db,
	backupsDir: string,
	onError: (what: string, error: unknown) => void,
): void {
	const report = (error: unknown) =>
		onError(
			"the notes of backups could not be taken over from the database that was replaced",
			error,
		);
	const merged = join(backupsDir, MERGED_FILE);
	let copies: { path: string; at: number }[];
	let done = 0;
	try {
		copies = readdirSync(backupsDir)
			.filter((n) => n.startsWith("pre-rollback-") && n.endsWith(".db"))
			.map((n) => {
				const path = join(backupsDir, n);
				return { path, at: Math.floor(statSync(path).mtimeMs) };
			})
			.sort((a, b) => a.at - b.at);
		if (copies.length === 0) return;
		try {
			done = Number(readFileSync(merged, "utf8")) || 0;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	} catch (error) {
		// no folder yet: no rollback ever made a copy
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error);
		return;
	}
	for (const copy of copies)
		try {
			if (copy.at <= done) continue;
			if (!neverReplaced(db, copy.at)) mergeNotesFrom(db, copy.path);
			writeFileSync(merged, String(copy.at), { mode: 0o600 });
		} catch (error) {
			report(error);
		}
}
