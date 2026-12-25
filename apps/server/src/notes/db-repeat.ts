import { createHash } from "node:crypto";
import {
	applyAll,
	asDate,
	asReminder,
	type DbCommand,
	type DbDone,
	type DbEntry,
	type DbState,
	type DbTouched,
	dayOfInstant,
	dbDone,
	dbDueColumn,
	dbReminderColumn,
	EntryMap,
	isDone,
	type JsonValue,
	type NotesDbRepeated,
	nextOccurrence,
	orderBetween,
} from "@neo/shared";

// Repeats: a to-do that becomes done and has a rule gets its next one in the same change. The rule moves to the new entry,
// so that unticking and ticking again makes no second one, and the inverses of both go back to the device together.

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/**
 * The id of the next one, worked out from the entry and its new due day, so that the same tick gives the same one. `n`
 * counts past those that were deleted since.
 */
function nextId(
	databaseId: string,
	entryId: string,
	day: string,
	n: number,
): string {
	const bytes = createHash("sha256")
		.update(`${databaseId}\n${entryId}\n${day}\n${n}`)
		.digest();
	return Array.from(
		{ length: 12 },
		(_, i) => ALPHABET[(bytes[i] as number) % ALPHABET.length],
	).join("");
}

/** The sort key of the entry that follows in the own order, or null. */
function following(entries: Iterable<DbEntry>, sort: string): string | null {
	let found: string | null = null;
	for (const entry of entries)
		if (entry.sort > sort && (found === null || entry.sort < found))
			found = entry.sort;
	return found;
}

export interface Repeats {
	state: DbState;
	/** To apply in front of the request's own inverses. */
	inverses: DbCommand[];
	/** Entries made or changed. */
	touched: DbTouched;
	repeated: NotesDbRepeated[];
}

/**
 * The next ones for what `commands` ticked. `before` holds every entry as it was, `state` what the commands left of those
 * they needed (`touched`). The state given back holds every entry.
 */
export function makeRepeats({
	databaseId,
	commands,
	before,
	beforeDone,
	state,
	touched,
	now,
	timeZone,
}: {
	databaseId: string;
	commands: readonly DbCommand[];
	before: ReadonlyMap<string, DbEntry>;
	/** "Done" as it was before the request. */
	beforeDone: DbDone;
	state: DbState;
	/** The entries the commands changed. */
	touched: readonly string[];
	now: number;
	timeZone: string;
}): Repeats {
	const result: Repeats = {
		state,
		inverses: [],
		touched: { entries: [], schema: false, changes: [] },
		repeated: [],
	};
	const done = dbDone(state.schema);
	const due = dbDueColumn(state.schema);
	const reminder = dbReminderColumn(state.schema);
	if (!done.ok || !due || !reminder) return result;
	// Only a tick: a new type or role of a column is not somebody doing a to-do.
	const ticked = new Set(
		commands.flatMap((c) =>
			c.op === "entry.set" && c.column === done.column.id ? [c.entry] : [],
		),
	);
	/** The state with every entry: made only when there is something to make, for 10,000 of them. */
	let complete = false;
	const completeState = () => {
		if (complete) return;
		complete = true;
		const all = new Map(before);
		for (const id of touched) {
			const entry = state.entries.get(id);
			if (entry) all.set(id, entry);
			else all.delete(id);
		}
		result.state = { ...result.state, entries: EntryMap.from(all.values()) };
	};
	for (const id of ticked) {
		const was = before.get(id);
		const entry = result.state.entries.get(id);
		if (!entry || entry.deletedAt !== null || !isDone(done, entry)) continue;
		if (was && beforeDone.ok && isDone(beforeDone, was)) continue;
		const value = entry.values[reminder.id];
		const rule = asReminder(value)?.repeat;
		const date = asDate(entry.values[due.id]);
		if (!rule || !date) continue;
		const occurrence = nextOccurrence({
			due: date,
			value,
			doneAt: now,
			timeZone,
		});
		if (!occurrence) {
			if (rule.until !== undefined)
				result.repeated.push({ entryId: id, next: null, why: "until" });
			continue;
		}
		completeState();
		const day = occurrence.due.end ?? occurrence.due.start;
		const newDay = typeof day === "string" ? day : dayOfInstant(day, timeZone);
		let newId = nextId(databaseId, id, newDay, 0);
		let there = result.state.entries.get(newId);
		for (let n = 1; there && there.deletedAt !== null; n++) {
			newId = nextId(databaseId, id, newDay, n);
			there = result.state.entries.get(newId);
		}
		const { repeat: _moved, ...kept } = value as Record<string, JsonValue>;
		const strip: DbCommand = {
			op: "entry.set",
			entry: id,
			column: reminder.id,
			value: kept,
		};
		const add: DbCommand[] = [];
		if (!there) {
			const values: Record<string, JsonValue> = { ...entry.values };
			delete values[done.column.id];
			// A choice goes back to what it was before the tick.
			const old = was?.values[done.column.id];
			if (
				done.option !== undefined &&
				old !== done.option &&
				done.column.options?.some((o) => o.id === old)
			)
				values[done.column.id] = old as JsonValue;
			values[due.id] = occurrence.due as JsonValue;
			values[reminder.id] = occurrence.value as unknown as JsonValue;
			add.push({
				op: "entry.add",
				asWas: true,
				entry: {
					id: newId,
					title: entry.title,
					values,
					sort: orderBetween(
						entry.sort,
						following(result.state.entries.values(), entry.sort),
					),
					createdAt: now,
					deletedAt: null,
					pageId: null,
				},
			});
		}
		const applied = applyAll(result.state, [...add, strip]);
		if (!applied.ok) {
			// The tick stands, and the rule stays where it is.
			result.repeated.push({ entryId: id, next: null, why: "full" });
			continue;
		}
		result.state = applied.state;
		result.inverses.unshift(...applied.inverses);
		result.touched.entries.push(...applied.touched.entries);
		result.touched.changes.push(...applied.touched.changes);
		const next = applied.state.entries.get(newId) ?? (there as DbEntry);
		result.repeated.push({
			entryId: id,
			next: {
				entryId: newId,
				title: next.title,
				due: asDate(next.values[due.id]) ?? occurrence.due,
			},
		});
	}
	return result;
}
