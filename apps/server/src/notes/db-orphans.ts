import {
	type DbSchema,
	entryBytes,
	isKnownColumnType,
	type JsonValue,
	NotesDbId,
	parseDbSchema,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { noteDatabase } from "../db/schema.js";
import type { DbVersions } from "./db-versions.js";
import { storedJson, undamaged } from "./stored.js";

// The one thing that removes values of a database for good without the owner asking: values of columns that neither the
// columns nor any kept version know. It rather keeps too much. A value goes only after neod has RUN for a week and seen
// its column unknown all along, counted at most an hour per pass, so that a wrong clock, a restart or a server that was off
// brings nothing forward. With anything in the columns, views or a kept version that this neod does not know (a later one
// wrote it), or a version that cannot be read, nothing of that database is touched.

const WAIT_MS = 7 * 24 * 3_600_000;
const PASS_MS = 3_600_000;

/** `note_database.orphans`. */
interface Seen {
	/** The last pass. */
	at: number;
	/** For how long each unknown column id has been seen, by passes. */
	ms: Record<string, number>;
}

const only = (value: object, keys: string): boolean => {
	const known = new Set(keys.split(" "));
	return Object.keys(value).every((key) => known.has(key));
};

/** The column ids a schema knows, or null when not all of it is understood. */
export function knownColumns(input: unknown): string[] | null {
	const parsed = parseDbSchema(input);
	if (!parsed.ok) return null;
	const schema: DbSchema = parsed.value;
	const understood =
		only(schema, "titleName columns views roles") &&
		schema.columns.every(
			(c) =>
				only(c, "id name type options kinds from") &&
				isKnownColumnType(c.type) &&
				(c.options ?? []).every((o) => only(o, "id name colour")),
		) &&
		schema.views.every(
			(v) =>
				only(
					v,
					"id name kind filter sorts groupBy hideEmptyGroups collapsed hidden order widths sums dateBy period showDone",
				) &&
				["table", "board", "calendar", "todo"].includes(v.kind) &&
				(!v.filter ||
					(only(v.filter, "match conditions") &&
						v.filter.conditions.every((c) => only(c, "column op value")))) &&
				(v.sorts ?? []).every((s) => only(s, "column dir")),
		) &&
		only(schema.roles, "done due reminder") &&
		Object.values(schema.roles).every((r) =>
			only(r as object, "column option"),
		);
	if (!understood) return null;
	return schema.columns.flatMap((c) => [c.id, ...(c.from ?? [])]);
}

/** Takes the columns of `schema` out of what was counted: a column that was back starts its week anew. */
export function forgetSeen(orphans: unknown, schema: DbSchema): Seen | null {
	const seen = orphans as Seen | null;
	if (!seen) return null;
	const ms = { ...seen.ms };
	for (const column of schema.columns) delete ms[column.id];
	return { ...seen, ms };
}

/** One pass over one database. True when values were removed (its revision has then grown by one). */
export function sweepValues(
	deps: { db: Db; clock: () => number; versions: DbVersions },
	databaseId: string,
): boolean {
	const { db, versions } = deps;
	const client = db.$client;
	const row = undamaged("database", databaseId, () =>
		db
			.select()
			.from(noteDatabase)
			.where(eq(noteDatabase.noteId, databaseId))
			.get(),
	);
	if (!row) return false;
	const keep = (orphans: Seen | null) => {
		if (orphans === null && row.orphans === null) return;
		db.update(noteDatabase)
			.set({ orphans })
			.where(eq(noteDatabase.noteId, databaseId))
			.run();
	};

	const stored = client
		.prepare(
			"select distinct j.key from note_entry e, json_each(e.data) j where e.database_id = ?",
		)
		.pluck()
		.all(databaseId) as string[];
	const current = knownColumns(row.schema);
	const known = new Set(current);
	let unknown = stored.filter(
		(key) => !known.has(key) && NotesDbId.safeParse(key).success,
	);
	// The kept versions are only read when the columns of today leave something over.
	if (current && unknown.length > 0) {
		try {
			for (const { id } of versions.list(databaseId)) {
				const columns = knownColumns(versions.schema(databaseId, id));
				if (!columns) {
					unknown = [];
					break;
				}
				for (const column of columns) known.add(column);
			}
		} catch {
			unknown = [];
		}
		unknown = unknown.filter((key) => !known.has(key));
	}
	if (!current || unknown.length === 0) {
		keep(null);
		return false;
	}
	const now = deps.clock();
	const before = row.orphans as Seen | null;
	const passed = before ? Math.min(Math.max(now - before.at, 0), PASS_MS) : 0;
	const ms: Record<string, number> = {};
	for (const id of unknown) {
		const counted = before?.ms[id];
		ms[id] = counted === undefined ? 0 : counted + passed;
	}
	const due = new Set(unknown.filter((id) => (ms[id] as number) >= WAIT_MS));
	for (const id of due) delete ms[id];
	if (due.size === 0) {
		keep({ at: now, ms });
		return false;
	}

	const update = client.prepare(
		"update note_entry set data = ?, bytes = ? where database_id = ? and id = ?",
	);
	client.transaction(() => {
		const entries = client
			.prepare("select id, title, data from note_entry where database_id = ?")
			.all(databaseId) as { id: string; title: string; data: string }[];
		for (const entry of entries) {
			const values = storedJson<Record<string, JsonValue>>(
				entry.data,
				"values",
				entry.id,
			);
			const found = Object.keys(values).filter((key) => due.has(key));
			if (found.length === 0) continue;
			for (const key of found) delete values[key];
			update.run(
				JSON.stringify(values),
				entryBytes({ title: entry.title, values } as never),
				databaseId,
				entry.id,
			);
		}
		db.update(noteDatabase)
			.set({ rev: row.rev + 1, orphans: { at: now, ms } })
			.where(eq(noteDatabase.noteId, databaseId))
			.run();
	})();
	return true;
}
