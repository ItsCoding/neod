import {
	addDays,
	compareDue,
	type DbDateValue,
	type DbReminderValue,
	type DbSchema,
	type DbSpan,
	dayCounter,
	dayOfInstant,
	dbDone,
	dbDueColumn,
	dbReminderColumn,
	instantOf,
	type NotesDbTodo,
	type NotesDbTodos,
	plainDay,
	spanOf,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { storedJson } from "./stored.js";

// What is due over all to-do lists, for the lists' overview and the Today tile. Reading 50 databases of 10,000 entries for
// every question would take a second, so of each database a small index stays in memory: id and due time of the entries
// that are open and have a date, sorted by due time. It is made again when the database's revision changed. Titles are not
// kept: only those of the few entries that are answered are read.

/** What a cell holds as JSON text, or null when it cannot be read: a plain text is not JSON. */
function cell<T>(text: string, id: string): T | null {
	try {
		return storedJson<T>(text, "values", id);
	} catch {
		return null;
	}
}

/** How many of each group are answered. */
const SHOWN = 50;

/** The setting that names the to-do list added to last without naming one; neod's, so that all devices agree. */
export const LAST_LIST_KEY = "notes.db.lastTodoList";

/** The list to add to when none is named: the one used last, else the first one. */
export function usualList(db: Db, lists: TodoList[]): TodoList | undefined {
	const id = db
		.select()
		.from(setting)
		.where(eq(setting.key, LAST_LIST_KEY))
		.get()?.value;
	return lists.find((l) => l.id === id) ?? lists[0];
}

export interface TodoList {
	id: string;
	title: string;
	rev: number;
	schema: DbSchema;
	/** The id of the date column. */
	due: string;
	/** The id of the reminder column, if the list has one. */
	reminder?: string;
}

/**
 * The live databases that have both "done" and "due", in the order of the sidebar.
 */
export function todoLists(db: Db): TodoList[] {
	const client = db.$client;
	const rows = client
		.prepare(
			`select d.note_id as id, d.rev, d.schema, n.title from note_database d
				join note n on n.id = d.note_id where n.trashed_at is null`,
		)
		.all() as { id: string; rev: number; schema: string; title: string }[];
	if (rows.length === 0) return [];
	const found = new Map<string, TodoList>();
	for (const row of rows) {
		// A damaged list is not one of them: the others are still answered.
		try {
			const schema = storedJson<DbSchema>(row.schema, "database", row.id);
			const due = dbDueColumn(schema);
			if (dbDone(schema).ok && due)
				found.set(row.id, {
					...row,
					schema,
					due: due.id,
					reminder: dbReminderColumn(schema)?.id,
				});
		} catch {}
	}
	// Depth first, as the sidebar shows it.
	const children = new Map<string | null, string[]>();
	for (const node of client
		.prepare(
			`select id, parent_id as parent from note where trashed_at is null
				order by sort, created_at, id`,
		)
		.all() as { id: string; parent: string | null }[]) {
		const list = children.get(node.parent);
		if (list) list.push(node.id);
		else children.set(node.parent, [node.id]);
	}
	const ordered: TodoList[] = [];
	const walk = (parent: string | null) => {
		for (const id of children.get(parent) ?? []) {
			const list = found.get(id);
			if (list) ordered.push(list);
			walk(id);
		}
	};
	walk(null);
	return ordered;
}

/** The open entries with a date of one database, by due time; one column per array to stay small. */
interface Index {
	rev: number;
	ids: string[];
	last: Int32Array;
	timed: Uint8Array;
	end: Float64Array;
}

/** The first position from which `after` holds; it must hold for all that follow. */
function firstWhere(length: number, after: (i: number) => boolean): number {
	let low = 0;
	let high = length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (after(middle)) high = middle;
		else low = middle + 1;
	}
	return low;
}

type Found = DbSpan & { list: number; position: number; id: string };

export interface DbTodos {
	todos(days: number): Promise<NotesDbTodos>;
}

export function createDbTodos(deps: {
	db: Db;
	clock: () => number;
	timeZone: string;
}): DbTodos {
	const { db, clock, timeZone } = deps;
	const client = db.$client;
	const indexes = new Map<string, Index>();

	const build = (list: TodoList): Index => {
		const done = dbDone(list.schema);
		if (!done.ok) throw new Error("not a to-do list");
		const rows = client
			.prepare(
				`select id, sort, json_extract(data, @due) as due from note_entry
					where database_id = @id and deleted_at is null
						and case when json_valid(data) then json_extract(data, @due) is not null
							and json_extract(data, @done) is not @value else 0 end`,
			)
			.all({
				id: list.id,
				due: `$."${list.due}"`,
				done: `$."${done.column.id}"`,
				// A tick is read back as 1.
				value: done.option ?? 1,
			}) as { id: string; sort: string; due: string }[];
		const dayOf = dayCounter(timeZone);
		const dated: (DbSpan & { id: string; sort: string })[] = [];
		for (const row of rows) {
			const span = spanOf(cell(row.due, row.id), dayOf);
			if (span) dated.push({ ...span, id: row.id, sort: row.sort });
		}
		dated.sort(
			(a, b) =>
				compareDue(a, b) ||
				(a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : a.id < b.id ? -1 : 1),
		);
		const index = {
			rev: list.rev,
			ids: dated.map((d) => d.id),
			last: Int32Array.from(dated, (d) => d.last),
			timed: Uint8Array.from(dated, (d) => Number(d.timed)),
			end: Float64Array.from(dated, (d) => d.end),
		};
		indexes.set(list.id, index);
		return index;
	};

	const current = (list: TodoList): Index | undefined => {
		const index = indexes.get(list.id);
		return index?.rev === list.rev ? index : undefined;
	};

	return {
		async todos(days) {
			// Making many indexes takes a moment: let other requests through between two of them.
			for (const list of todoLists(db)) {
				if (current(list)) continue;
				build(list);
				await new Promise((resolve) => setImmediate(resolve));
			}
			// From here on in one go, so that the answer is of one moment.
			const lists = todoLists(db);
			const ids = new Set(lists.map((l) => l.id));
			for (const id of indexes.keys()) if (!ids.has(id)) indexes.delete(id);

			const now = clock();
			const day = dayOfInstant(now, timeZone);
			const today = plainDay(day);
			const counts = { overdue: 0, today: 0, week: 0 };
			// The next midnight, or before it the next time of today that passes.
			const tomorrow = addDays(day, 1);
			let nextChange = instantOf(tomorrow, "00:00", timeZone);
			const found: Record<keyof typeof counts, Found[]> = {
				overdue: [],
				today: [],
				week: [],
			};
			for (const [n, list] of lists.entries()) {
				const index = current(list) ?? build(list);
				const { last, timed, end } = index;
				const length = index.ids.length;
				const l = (i: number) => last[i] as number;
				// Due today: first the whole days, then the times by their end.
				const from = firstWhere(length, (i) => l(i) >= today);
				const to = firstWhere(length, (i) => l(i) > today);
				const times = firstWhere(
					length,
					(i) => l(i) > today || (l(i) === today && timed[i] === 1),
				);
				const open =
					times +
					firstWhere(to - times, (i) => (end[times + i] as number) >= now);
				const week = firstWhere(length, (i) => l(i) > today + days);
				// Overdue from the millisecond after its end.
				if (open < to && timed[open] === 1)
					nextChange = Math.min(nextChange, (end[open] as number) + 1);
				const take = (
					group: keyof typeof counts,
					...parts: [number, number][]
				) => {
					let taken = 0;
					for (const [start, stop] of parts) {
						counts[group] += stop - start;
						for (let i = start; i < stop && taken < SHOWN; i++, taken++)
							found[group].push({
								first: l(i),
								last: l(i),
								timed: timed[i] === 1,
								start: end[i] as number,
								end: end[i] as number,
								list: n,
								position: i,
								id: index.ids[i] as string,
							});
					}
				};
				take("overdue", [0, from], [times, open]);
				take("today", [from, times], [open, to]);
				take("week", [to, week]);
			}

			const read = client.prepare(
				`select e.title, json_extract(e.data, ?) as due, json_extract(e.data, ?) as reminder,
					n.id as page from note_entry e
					left join note n on n.id = e.page_id and n.trashed_at is null
					where e.database_id = ? and e.id = ?`,
			);
			const items = (group: Found[]): NotesDbTodo[] =>
				group
					.sort(
						(a, b) =>
							compareDue(a, b) || a.list - b.list || a.position - b.position,
					)
					.slice(0, SHOWN)
					.map((item) => {
						const list = lists[item.list] as TodoList;
						const row = read.get(
							`$."${list.due}"`,
							// No column of that name: a list without reminders.
							`$."${list.reminder ?? "none"}"`,
							list.id,
							item.id,
						) as {
							title: string;
							due: string;
							reminder: string | null;
							page: string | null;
						};
						const reminder =
							row.reminder === null
								? null
								: cell<DbReminderValue>(row.reminder, item.id);
						return {
							databaseId: list.id,
							list: list.title,
							entryId: item.id,
							title: row.title,
							due: storedJson<DbDateValue>(row.due, "values", item.id),
							overdueDays: Math.max(0, today - item.last),
							pageId: row.page,
							...(reminder === null ? {} : { reminder }),
						};
					});
			const adds = usualList(db, lists);
			return {
				day,
				timeZone,
				now,
				nextChange,
				addsTo: adds ? { id: adds.id, title: adds.title } : null,
				lists: lists.map(({ id, title }) => ({ id, title })),
				overdue: items(found.overdue),
				today: items(found.today),
				week: items(found.week),
				counts,
			};
		},
	};
}
