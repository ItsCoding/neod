// The pure parts of the to-do list: its groups as the screen shows them, the words for a due date, and the choosing of what
// "done" and "due" are. The grouping itself is the server's own function (`groupDue`).
import {
	compareDue,
	DB_DUE_GROUPS,
	type DbColumn,
	type DbCommand,
	type DbDateValue,
	type DbDueGroup,
	type DbEntry,
	type DbSchema,
	type DbView,
	dayCounter,
	dayOfInstant,
	dbDone,
	dbDueColumn,
	groupDue,
	type NotesDbGroupInfo,
	plainDay,
	spanOf,
} from "@neo/shared";
import {
	formatDate,
	formatTime,
	formatWeekdayDate,
	zoneParts,
} from "@/lib/format";

export const GROUP_LABELS: Record<DbDueGroup, string> = {
	overdue: "Overdue",
	today: "Today",
	week: "Next 7 days",
	later: "Later",
	none: "No date",
	done: "Done",
};

/** Whether this view can be shown as a to-do list now. */
export const isDueList = (schema: DbSchema, view: DbView | undefined) =>
	view?.kind === "todo" && dbDone(schema).ok && dbDueColumn(schema) !== null;

/** What the server said about the groups, at the last read. */
export type DueServer = {
	/** The group each entry read was in. */
	membership: Map<string, DbDueGroup>;
	groups: NotesDbGroupInfo[];
	day: string;
	timeZone: string;
	/** How far the server's clock is ahead of this device's. */
	skew: number;
};

/** Which group each entry of an answer stands in: the groups say how many of the entries, in their order, are theirs. */
export function membershipOf(
	entries: readonly DbEntry[],
	groups: readonly NotesDbGroupInfo[],
): Map<string, DbDueGroup> {
	const found = new Map<string, DbDueGroup>();
	let at = 0;
	for (const group of groups) {
		const end = at + (group.shown ?? group.count);
		for (const entry of entries.slice(at, end))
			found.set(entry.id, group.key as DbDueGroup);
		at = end;
	}
	return found;
}

export type DueGroupView = {
	key: DbDueGroup;
	label: string;
	/** All of them, also the ones not read. */
	count: number;
	entries: DbEntry[];
	/** There are more to load. */
	more: boolean;
};

export type DueView = {
	/** The day that counts as today: the server's. */
	day: string;
	timeZone: string;
	/** The present moment as the server has it. */
	now: number;
	groups: DueGroupView[];
	doneOpen: boolean;
	/** Ticked a moment ago, and still shown where they were. */
	lingering: ReadonlySet<string>;
};

export function dueView(input: {
	schema: DbSchema;
	rows: readonly DbEntry[];
	server: DueServer | null;
	/** Entries this device added since the last read. */
	fresh: ReadonlySet<string>;
	lingering: ReadonlyMap<string, DbDueGroup>;
	doneOpen: boolean;
	now: number;
	timeZone: string;
}): DueView {
	const { schema, rows, server, lingering, doneOpen } = input;
	const timeZone = server?.timeZone ?? input.timeZone;
	const now = input.now + (server?.skew ?? 0);
	const day = dayOfInstant(now, timeZone);
	const groups = groupDue(schema, rows, { timeZone, today: day, now });
	const current = new Map<string, DbDueGroup>();
	for (const group of groups)
		for (const entry of group.entries)
			current.set(entry.id, group.key as DbDueGroup);
	/** The server's counts, moved by what changed here since. */
	const counts = new Map<string, number>();
	if (server) {
		for (const g of server.groups) counts.set(String(g.key), g.count);
		const move = (key: string | undefined, by: number) => {
			if (key) counts.set(key, Math.max(0, (counts.get(key) ?? 0) + by));
		};
		for (const [id, was] of server.membership) {
			const is = current.get(id);
			if (is === was) continue;
			move(was, -1);
			move(is, 1);
		}
		for (const id of input.fresh)
			if (!server.membership.has(id)) move(current.get(id), 1);
	}
	// What was ticked a moment ago stays where it was, among the others by the same order.
	const shown = new Map<string, DbEntry[]>(
		groups.map((g) => [g.key as string, [...g.entries]]),
	);
	const column = dbDueColumn(schema);
	const dayOf = dayCounter(timeZone);
	const spanFor = (e: DbEntry) =>
		column ? spanOf(e.values[column.id], dayOf) : null;
	for (const [id, key] of lingering) {
		if (current.get(id) !== "done" || key === "done") continue;
		const entry = shown.get("done")?.find((e) => e.id === id);
		const list = shown.get(key);
		if (!entry || !list) continue;
		shown.set(
			"done",
			(shown.get("done") as DbEntry[]).filter((e) => e !== entry),
		);
		const due = spanFor(entry);
		const at = list.findIndex((other) => {
			const b = spanFor(other);
			const by = due && b ? compareDue(due, b) : 0;
			return by < 0 || (by === 0 && other.sort > entry.sort);
		});
		list.splice(at < 0 ? list.length : at, 0, entry);
		counts.set(key, (counts.get(key) ?? 0) + 1);
		counts.set("done", Math.max(0, (counts.get("done") ?? 0) - 1));
	}
	return {
		day,
		timeZone,
		now,
		doneOpen,
		lingering: new Set(lingering.keys()),
		groups: DB_DUE_GROUPS.map((key) => {
			const entries = shown.get(key) ?? [];
			const info = server?.groups.find((g) => g.key === key);
			return {
				key,
				label: GROUP_LABELS[key],
				count: server
					? Math.max(counts.get(key) ?? 0, entries.length)
					: entries.length,
				entries: key === "done" && !doneOpen ? [] : entries,
				more: Boolean(info?.next),
			};
		}),
	};
}

/** The entries of a group that are due at the very same time as `id`: only among those does the own order count. */
export function sameDue(
	entries: readonly DbEntry[],
	column: string,
	id: string,
	timeZone: string,
): { from: number; to: number } {
	const dayOf = dayCounter(timeZone);
	const spans = entries.map((e) => spanOf(e.values[column], dayOf));
	const at = entries.findIndex((e) => e.id === id);
	const same = (i: number) => {
		const a = spans[at];
		const b = spans[i];
		return a && b ? compareDue(a, b) === 0 : !a && !b;
	};
	let from = at;
	let to = at;
	while (from > 0 && same(from - 1)) from--;
	while (to < entries.length - 1 && same(to + 1)) to++;
	return { from, to };
}

// --- words for a date --------------------------------------------------------------------------------------------------

export type DueWords = {
	text: string;
	/** "3 days late". */
	late?: string;
	tone: "late" | "today" | "";
};

/** When an entry is due, in the server's zone: at the end of its date. */
export function dueWords(
	value: DbDateValue,
	today: string,
	timeZone: string,
	now: number,
	done = false,
): DueWords {
	const at = value.end ?? value.start;
	const timed = typeof at === "number";
	const day = timed ? dayOfInstant(at, timeZone) : (at as string);
	const days = plainDay(today) - plainDay(day);
	const noon = new Date(`${day}T12:00:00Z`);
	const name =
		day === today
			? "Today"
			: day.slice(0, 4) === today.slice(0, 4)
				? formatWeekdayDate(noon, "UTC")
				: formatDate(noon, "UTC");
	const text = timed ? `${name}, ${formatTime(at, timeZone)}` : name;
	if (done) return { text, tone: "" };
	if (days > 0)
		return {
			text,
			late: days === 1 ? "1 day late" : `${days} days late`,
			tone: "late",
		};
	if (timed && (at as number) < now) return { text, tone: "late" };
	return { text, tone: days === 0 ? "today" : "" };
}

/** Another day for a date, keeping its time of day (in the server's zone) and how long it lasts. */
export function moveToDay(
	value: DbDateValue | undefined,
	day: string,
	timeZone: string,
): DbDateValue {
	if (!value) return { time: false, start: day };
	const last = value.end ?? value.start;
	const lastDay =
		typeof last === "number" ? dayOfInstant(last, timeZone) : (last as string);
	const by = plainDay(day) - plainDay(lastDay);
	const shift = (at: string | number): string | number => {
		if (typeof at !== "number")
			return new Date((plainDay(at) + by) * 86_400_000)
				.toISOString()
				.slice(0, 10);
		const moved = at + by * 86_400_000;
		// Over a change of summer time the same clock time is another number of hours away.
		const off = clockMinutes(at, timeZone) - clockMinutes(moved, timeZone);
		return moved + (((off + 2160) % 1440) - 720) * 60_000;
	};
	return {
		...value,
		start: shift(value.start),
		...(value.end === undefined ? {} : { end: shift(value.end) }),
	} as DbDateValue;
}

const clockMinutes = (at: number, timeZone: string) =>
	zoneParts(at, timeZone).minutes % 1440;

// --- choosing "due" and "done" -----------------------------------------------------------------------------------------

/** A value of a select: a column, a column with a choice, or a new one. */
export const NEW = "new";

export type DoneChoice = { value: string; label: string };

export function doneChoices(schema: DbSchema): DoneChoice[] {
	return schema.columns.flatMap((c) => {
		if (c.type === "checkbox")
			return [{ value: c.id, label: `“${c.name}” is ticked` }];
		if (c.type !== "choice") return [];
		return (c.options ?? []).map((o) => ({
			value: `${c.id}:${o.id}`,
			label: `“${c.name}” is “${o.name}”`,
		}));
	});
}

export const dueChoices = (schema: DbSchema): DbColumn[] =>
	schema.columns.filter((c) => c.type === "date");

/** What is most likely meant; what still works is kept. */
export function guessRoles(schema: DbSchema): { due: string; done: string } {
	const dates = dueChoices(schema);
	const due =
		dbDueColumn(schema)?.id ??
		(dates.find((c) => /due|deadline|until|\bby\b/i.test(c.name)) ?? dates[0])
			?.id ??
		NEW;
	const now = dbDone(schema);
	if (now.ok)
		return {
			due,
			done: now.option ? `${now.column.id}:${now.option}` : now.column.id,
		};
	const ticks = schema.columns.filter((c) => c.type === "checkbox");
	const named = /^(done|finished|completed?)\b/i;
	const tick = ticks.find((c) => named.test(c.name));
	if (tick) return { due, done: tick.id };
	for (const column of schema.columns) {
		if (column.type !== "choice") continue;
		const option = column.options?.find((o) => named.test(o.name));
		if (option) return { due, done: `${column.id}:${option.id}` };
	}
	return { due, done: ticks[0]?.id ?? NEW };
}

const freeName = (schema: DbSchema, base: string) => {
	const taken = new Set(schema.columns.map((c) => c.name));
	let name = base;
	for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
	return name;
};

/** The commands of the answer: only the columns and roles, never an entry. */
export function roleCommands(
	schema: DbSchema,
	chosen: { due: string; done: string },
	newId: () => string,
): DbCommand[] {
	const commands: DbCommand[] = [];
	const add = (name: string, type: "date" | "checkbox") => {
		const column = { id: newId(), name: freeName(schema, name), type };
		commands.push({ op: "column.add", column });
		return column.id;
	};
	const due = chosen.due === NEW ? add("Due", "date") : chosen.due;
	const [column = "", option] = (
		chosen.done === NEW ? add("Done", "checkbox") : chosen.done
	).split(":");
	commands.push({ op: "role.set", role: "due", value: { column: due } });
	commands.push({
		op: "role.set",
		role: "done",
		value: option ? { column, option } : { column },
	});
	return commands;
}

/** Why the list cannot be shown, in words for the owner. */
export function missingWords(schema: DbSchema): string[] {
	const words: string[] = [];
	const done = dbDone(schema);
	if (!done.ok) words.push(done.message);
	if (!dbDueColumn(schema)) {
		const role = schema.roles.due;
		words.push(
			!role
				? "This list has no “due” date yet. Choose one first."
				: schema.columns.some((c) => c.id === role.column)
					? "The column for “due” was changed. Choose one again."
					: "The column for “due” was deleted. Choose one again.",
		);
	}
	return words;
}
