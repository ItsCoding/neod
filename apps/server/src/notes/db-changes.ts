import {
	type DbFieldChange,
	type JsonValue,
	type NotesDbEntryChange,
	sameJson,
	thinningClock,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { storedJson } from "./stored.js";
import { FIRST_VERSIONS } from "./versions.js";

// The list of changes of each entry (`note_entry_change`): which field, from what, to what, when and by which device.

/** Typing in one field by one device is one line for this long. */
const ONE_LINE_MS = 10 * 60_000;
const PER_ENTRY = 200;
/** What the lines of one entry may hold together; the newest line stays also when it alone holds more. */
const PER_ENTRY_BYTES = 256 * 1024;
const KEPT_MS = 365 * 24 * 3_600_000;
/** The "now" the last pruning went by (see `thinningClock`). */
const PRUNED_KEY = "notes.db.changes.prunedAt";

/** `what`, as stored; `since` is when the line began. */
interface What {
	field: string;
	before: JsonValue;
	after: JsonValue;
	since: number;
}

export interface DbChanges {
	/**
	 * Writes changes into the lists; moving an entry is none. With `typing`, a change of a value goes into the line of the
	 * same field by the same device when that began less than ten minutes ago. A step to `done` starts a line of its own:
	 * what stands before it is what unticking gives back. Called inside the change's transaction.
	 */
	record(
		databaseId: string,
		changes: readonly DbFieldChange[],
		device: string,
		typing: boolean,
		done?: { column: string; value: JsonValue },
	): void;
	/** Removes the lists of entries that are gone. */
	forget(databaseId: string, entryIds: readonly string[]): void;
	/** Newest first; `device` is the id. */
	list(
		databaseId: string,
		entryId: string,
	): (Omit<NotesDbEntryChange, "device"> & { device: string })[];
	/** Removes lines older than a year. */
	prune(): void;
}

export function createDbChanges(deps: {
	db: Db;
	clock: () => number;
}): DbChanges {
	const { db, clock } = deps;
	const client = db.$client;
	const latest = client.prepare(
		`select seq, device, what from note_entry_change
			where database_id = ? and entry_id = ? and json_extract(what, '$.field') = ? order by seq desc limit 1`,
	);
	const merge = client.prepare(
		"update note_entry_change set at = ?, what = ? where seq = ?",
	);
	const add = client.prepare(
		"insert into note_entry_change (database_id, entry_id, at, device, what) values (?, ?, ?, ?, ?)",
	);
	const cap = client.prepare(
		// Newest first, the line just written before all others.
		`delete from note_entry_change where seq in (
			select seq from (
				select seq, row_number() over newest as n, sum(length(cast(what as blob))) over newest as bytes
					from note_entry_change where database_id = @databaseId and entry_id = @entryId
					window newest as (order by seq = @written desc, seq desc rows unbounded preceding)
			) where n > ${PER_ENTRY} or (n > 1 and bytes > ${PER_ENTRY_BYTES}))`,
	);
	const forget = client.prepare(
		"delete from note_entry_change where database_id = ? and entry_id = ?",
	);

	return {
		record(databaseId, changes, device, typing, done) {
			const now = clock();
			for (const { entry, field, before, after } of changes) {
				if (field === "sort" || sameJson(before, after)) continue;
				const toDone = field === done?.column && after === done.value;
				if (typing && !toDone && field !== "entry" && field !== "deleted") {
					const last = latest.get(databaseId, entry, field) as
						| { seq: number; device: string; what: string }
						| undefined;
					const what =
						last && storedJson<What>(last.what, "change of an entry", entry);
					if (
						last &&
						what &&
						last.device === device &&
						now >= what.since &&
						now - what.since < ONE_LINE_MS &&
						sameJson(what.after, before) &&
						// Clearing, or going back, is a line of its own: else what was typed would be in no line.
						after !== null &&
						!sameJson(what.before, after)
					) {
						merge.run(now, JSON.stringify({ ...what, after }), last.seq);
						cap.run({ databaseId, entryId: entry, written: last.seq });
						continue;
					}
				}
				// A line that is not from typing never takes more typing into itself.
				const what: What = {
					field,
					before,
					after,
					since: typing && !toDone ? now : 0,
				};
				const { lastInsertRowid } = add.run(
					databaseId,
					entry,
					now,
					device,
					JSON.stringify(what),
				);
				cap.run({ databaseId, entryId: entry, written: lastInsertRowid });
			}
		},

		forget(databaseId, entryIds) {
			for (const entryId of entryIds) forget.run(databaseId, entryId);
		},

		list(databaseId, entryId) {
			const rows = client
				.prepare(
					`select seq, at, device, what from note_entry_change
						where database_id = ? and entry_id = ? order by at desc, seq desc`,
				)
				.all(databaseId, entryId) as {
				seq: number;
				at: number;
				device: string;
				what: string;
			}[];
			return rows.map(({ what, ...row }) => {
				const { field, before, after } = storedJson<What>(
					what,
					"change of an entry",
					entryId,
				);
				return { ...row, field, before, after };
			});
		},

		prune() {
			const previous = db
				.select()
				.from(setting)
				.where(eq(setting.key, PRUNED_KEY))
				.get()?.value;
			const kept = client
				.prepare(
					"select min(at) as oldest, max(at) as newest from note_entry_change where at >= ?",
				)
				.get(FIRST_VERSIONS) as {
				oldest: number | null;
				newest: number | null;
			};
			const now = thinningClock(
				typeof previous === "number" ? previous : null,
				clock(),
				kept.oldest,
				kept.newest,
			);
			db.insert(setting)
				.values({ key: PRUNED_KEY, value: now, updatedAt: clock() })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value: now, updatedAt: clock() },
				})
				.run();
			client
				.prepare("delete from note_entry_change where at < ?")
				.run(now - KEPT_MS);
		},
	};
}
