import { describe, expect, it } from "vitest";
import {
	applyAll,
	applyCommand,
	type DbCommand,
	type DbState,
	dbState,
	entriesNeeded,
	parseDbCommands,
} from "./notes-db-apply.js";
import { orderBetween } from "./notes-db-map.js";
import {
	type DbEntry,
	type DbSchema,
	NOTES_DB_LIMITS,
} from "./notes-db-types.js";

const id = (prefix: string, n: number) =>
	`${prefix}${String(n).padStart(12 - prefix.length, "0")}`;
const TEXT = id("c", 1);
const NUM = id("c", 2);
const CHOICE = id("c", 3);
const DATE = id("c", 4);
const MORE = id("c", 5);
const OPEN = id("o", 1);
const DONE = id("o", 2);
const VIEW = id("v", 1);
const E1 = id("e", 1);
const E2 = id("e", 2);

const schema = (): DbSchema => ({
	titleName: "Name",
	columns: [
		{ id: TEXT, name: "Notes", type: "text" },
		{ id: NUM, name: "Cost", type: "number" },
		{
			id: CHOICE,
			name: "Status",
			type: "choice",
			options: [
				{ id: OPEN, name: "Open", colour: "blue" },
				{ id: DONE, name: "Done", colour: "green" },
			],
		},
		{ id: DATE, name: "Due", type: "date" },
		{ id: MORE, name: "Rating", type: "rating", stars: 5 },
	],
	views: [
		{
			id: VIEW,
			name: "Table",
			kind: "table",
			sorts: [{ column: NUM, dir: "asc" }],
			hidden: [TEXT],
			widths: { [NUM]: 90 },
		},
	],
	roles: { done: { column: CHOICE, option: DONE }, due: { column: DATE } },
});

const entry = (key: string, more: Partial<DbEntry> = {}): DbEntry => ({
	id: key,
	title: "Roof",
	values: { [NUM]: 420, [CHOICE]: OPEN, [MORE]: { stars: 3 } },
	sort: orderBetween(null, null),
	createdAt: 1000,
	deletedAt: null,
	pageId: null,
	...more,
});

const start = () =>
	dbState(schema(), [entry(E1), entry(E2, { title: "Door" })]);

/** Everything that makes a state, in an order that does not depend on the map. */
const snapshot = (state: DbState) =>
	JSON.parse(
		JSON.stringify({
			schema: state.schema,
			stats: state.stats,
			entries: [...state.entries.values()].sort((a, b) =>
				a.id < b.id ? -1 : 1,
			),
		}),
	);

const must = (state: DbState, command: DbCommand) => {
	const result = applyCommand(state, command);
	if (!result.ok) throw new Error(`${command.op}: ${result.message}`);
	return result;
};

const refused = (state: DbState, command: DbCommand) => {
	const result = applyCommand(state, command);
	if (result.ok) throw new Error(`${command.op} was not refused`);
	return result;
};

const set = (entryId: string, column: string, value: unknown): DbCommand => ({
	op: "entry.set",
	entry: entryId,
	column,
	value,
});

describe("applyCommand", () => {
	it("sets a field and says what changed", () => {
		const state = start();
		const before = snapshot(state);
		const result = must(state, set(E1, NUM, 500));
		expect(result.state.entries.get(E1)?.values[NUM]).toBe(500);
		expect(snapshot(state)).toEqual(before);
		expect(result.touched).toEqual({
			entries: [E1],
			schema: false,
			changes: [{ entry: E1, field: NUM, before: 420, after: 500 }],
		});
	});

	it("removes an empty value", () => {
		for (const empty of [null, ""]) {
			const result = must(start(), set(E1, NUM, empty));
			expect(NUM in (result.state.entries.get(E1)?.values ?? {})).toBe(false);
		}
	});

	it.each([
		["a text in a number", NUM, "12"],
		["NaN", NUM, Number.NaN],
		["a day that does not exist", DATE, { time: false, start: "2026-02-30" }],
		[
			"an end before the start",
			DATE,
			{ time: false, start: "2026-02-02", end: "2026-02-01" },
		],
		["an object in a text", TEXT, { a: 1 }],
		["a huge text", TEXT, "x".repeat(NOTES_DB_LIMITS.textChars + 1)],
		["a value in an unknown column", MORE, 4],
		["emptying an unknown column", MORE, null],
		["an empty title", "title", ""],
	])("refuses %s", (_name, column, value) => {
		expect(refused(start(), set(E1, column, value)).code).toBe("invalid");
	});

	it("refuses commands on what is gone, in words", () => {
		const gone = must(start(), { op: "column.delete", column: NUM }).state;
		expect(refused(gone, set(E1, NUM, 1))).toMatchObject({
			code: "gone",
			message: "This column was deleted.",
		});
		const deleted = must(start(), {
			op: "entry.delete",
			entry: E1,
			at: 5,
		}).state;
		expect(refused(deleted, set(E1, NUM, 1)).message).toBe(
			"This entry was deleted.",
		);
		expect(
			refused(deleted, { op: "entry.delete", entry: E1, at: 6 }).code,
		).toBe("gone");
		const option = must(start(), {
			op: "option.delete",
			column: CHOICE,
			option: DONE,
		}).state;
		expect(refused(option, set(E1, CHOICE, DONE)).message).toBe(
			"This choice was deleted.",
		);
		const view = must(start(), { op: "view.delete", view: VIEW }).state;
		expect(
			refused(view, { op: "view.change", view: VIEW, patch: { name: "x" } })
				.message,
		).toBe("This view was deleted.");
		expect(refused(start(), set(id("e", 9), NUM, 1)).code).toBe("gone");
	});

	it("keeps the values of a deleted column", () => {
		const gone = must(start(), { op: "column.delete", column: NUM });
		expect(gone.state.entries.get(E1)?.values[NUM]).toBe(420);
		const back = must(gone.state, gone.inverse);
		expect(snapshot(back.state)).toEqual(snapshot(start()));
	});

	it("leaves a field alone that another device changed since", () => {
		const mine = must(start(), set(E1, NUM, 500));
		const theirs = must(mine.state, set(E1, NUM, 600)).state;
		expect(refused(theirs, mine.inverse).code).toBe("changed");
		const other = must(mine.state, set(E1, TEXT, "hi")).state;
		expect(
			must(other, mine.inverse).state.entries.get(E1)?.values,
		).toMatchObject({
			[NUM]: 420,
			[TEXT]: "hi",
		});
	});

	it("changes only the named keys of a view", () => {
		const first = must(start(), {
			op: "view.change",
			view: VIEW,
			patch: { name: "Mine" },
		});
		const second = must(first.state, {
			op: "view.change",
			view: VIEW,
			patch: { sorts: null },
		});
		const undone = must(second.state, first.inverse).state.schema.views[0];
		expect(undone?.name).toBe("Table");
		expect(undone?.sorts).toBeUndefined();
	});

	it("renames the title column", () => {
		const result = must(start(), {
			op: "column.rename",
			column: "title",
			name: "Job",
		});
		expect(result.state.schema.titleName).toBe("Job");
	});

	it("changes the type into a new column and keeps the old values", () => {
		const fresh = id("c", 8);
		const result = must(start(), {
			op: "column.changeType",
			column: NUM,
			to: { id: fresh, name: "Cost", type: "text" },
		});
		const { schema: after } = result.state;
		expect(after.columns[1]).toEqual({ id: fresh, name: "Cost", type: "text" });
		expect(after.views[0]).toMatchObject({
			sorts: [{ column: fresh, dir: "asc" }],
			widths: { [fresh]: 90 },
		});
		expect(result.state.entries.get(E1)?.values).toMatchObject({
			[NUM]: 420,
			[fresh]: "420",
		});
		const undone = must(result.state, result.inverse);
		expect(snapshot(undone.state)).toEqual(snapshot(start()));
		expect(snapshot(must(undone.state, undone.inverse).state)).toEqual(
			snapshot(result.state),
		);
	});

	it("keeps what was typed into the new column when the change is undone", () => {
		const fresh = id("c", 8);
		const changed = must(start(), {
			op: "column.changeType",
			column: NUM,
			to: { id: fresh, name: "Cost", type: "text" },
		});
		const typed = must(changed.state, set(E1, fresh, "about 500")).state;
		const undone = must(typed, changed.inverse).state;
		expect(undone.entries.get(E1)?.values).toMatchObject({
			[NUM]: 420,
			[fresh]: "about 500",
		});
		expect(undone.entries.get(E2)?.values[fresh]).toBeUndefined();
	});

	it("follows the type change into roles and status columns", () => {
		const fresh = id("c", 8);
		const result = must(start(), {
			op: "column.changeType",
			column: DATE,
			to: { id: fresh, name: "Due", type: "date" },
		});
		expect(result.state.schema.roles.due).toEqual({ column: fresh });
	});

	it("needs all entries for a type change", () => {
		const partial = dbState(schema(), [entry(E1)], {
			live: 2,
			total: 2,
			bytes: 100,
		});
		const command: DbCommand = {
			op: "column.changeType",
			column: NUM,
			to: { id: id("c", 8), name: "Cost", type: "text" },
		};
		expect(refused(partial, command).code).toBe("invalid");
		expect(entriesNeeded([command])).toBe("all");
		expect(
			entriesNeeded([set(E1, NUM, 1), set(E2, NUM, 1), set(E1, TEXT, "")]),
		).toEqual([E1, E2]);
	});

	it("counts entries and bytes from the totals, not from what is loaded", () => {
		const full = dbState(schema(), [], {
			live: NOTES_DB_LIMITS.entries,
			total: NOTES_DB_LIMITS.entries,
			bytes: 100,
		});
		expect(refused(full, { op: "entry.add", entry: entry(E1) }).code).toBe(
			"limit",
		);
		const heavy = dbState(schema(), [entry(E1)], {
			live: 1,
			total: 1,
			bytes: NOTES_DB_LIMITS.databaseBytes,
		});
		expect(refused(heavy, set(E1, TEXT, "more")).code).toBe("limit");
		expect(must(heavy, set(E1, NUM, null)).ok).toBe(true);
	});

	it("limits one entry", () => {
		const columns = Array.from({ length: 5 }, (_, i) => ({
			id: id("t", i),
			name: "T",
			type: "text",
		}));
		let state = dbState({ ...schema(), columns }, [entry(E1, { values: {} })]);
		const big = "x".repeat(NOTES_DB_LIMITS.textChars);
		for (const column of columns.slice(0, 3))
			state = must(state, set(E1, column.id, big)).state;
		expect(refused(state, set(E1, id("t", 3), big)).code).toBe("limit");
	});
});

describe("applyAll", () => {
	it("does all or nothing", () => {
		const state = start();
		const result = applyAll(state, [set(E1, NUM, 1), set(id("e", 9), NUM, 1)]);
		expect(result).toMatchObject({ ok: false, index: 1, code: "gone" });
	});

	it("undoes in reverse order and skips what another device changed", () => {
		const done = applyAll(start(), [
			set(E1, NUM, 1),
			set(E1, NUM, 2),
			set(E2, NUM, 3),
		]);
		if (!done.ok) throw new Error(done.message);
		const clean = applyAll(done.state, done.inverses, { undo: true });
		expect(clean.ok && snapshot(clean.state)).toEqual(snapshot(start()));
		const theirs = must(done.state, set(E2, NUM, 9)).state;
		const undone = applyAll(theirs, done.inverses, { undo: true });
		if (!undone.ok) throw new Error(undone.message);
		expect(undone.skipped).toEqual([
			{ index: 0, code: "changed", message: expect.any(String) },
		]);
		expect(undone.state.entries.get(E2)?.values[NUM]).toBe(9);
		expect(undone.state.entries.get(E1)?.values[NUM]).toBe(420);
	});
});

describe("undoing a new entry that has a page since", () => {
	const added = entry(id("e", 9), { title: "New entry", values: {} });
	const undo = (change: Partial<DbEntry>) => {
		const made = must(start(), { op: "entry.add", entry: added });
		const entries = made.state.entries.set({ ...added, ...change });
		const state = { ...made.state, entries };
		const result = applyAll(state, [made.inverse], { undo: true });
		if (!result.ok) throw new Error(result.message);
		return result.skipped;
	};

	it("says that it has a page, when only that came in between", () => {
		expect(undo({ pageId: id("p", 1) })).toMatchObject([
			{
				code: "changed",
				message:
					"This entry has a page now, so it was left. Delete the entry to remove it.",
			},
		]);
	});

	it("says another device when something else changed too", () => {
		expect(undo({ pageId: id("p", 1), title: "Door" })[0]?.message).toContain(
			"Another device",
		);
	});
});

describe("parseDbCommands", () => {
	it("takes commands and refuses everything else", () => {
		expect(parseDbCommands([set(E1, NUM, 1)]).ok).toBe(true);
		for (const bad of [
			null,
			[{ op: "entry.explode" }],
			[{ op: "entry.set", entry: "x", column: NUM, value: 1 }],
			[{ ...set(E1, NUM, 1), extra: 1 }],
			[
				{
					op: "view.change",
					view: VIEW,
					patch: JSON.parse('{"__proto__":{"a":1}}'),
				},
			],
			Array.from({ length: NOTES_DB_LIMITS.commands + 1 }, () =>
				set(E1, NUM, 1),
			),
		])
			expect(parseDbCommands(bad).ok).toBe(false);
	});

	it("leaves a later neod's column alone in apply too", () => {
		const command: DbCommand = {
			op: "column.add",
			column: { id: id("c", 9), name: "New", type: "rating" },
		};
		expect(refused(start(), command).code).toBe("invalid");
	});
});

// --- random sequences -------------------------------------------------------------------------------------------------

function random(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function randomCommands(seed: number) {
	const next = random(seed);
	const pick = <T>(items: readonly T[]): T | undefined =>
		items[Math.floor(next() * items.length)];
	let serial = 100;
	const fresh = (prefix: string) => id(prefix, ++serial);
	const value = (): unknown =>
		pick([
			null,
			"",
			"hello",
			"12",
			"a, b",
			"https://example.com",
			"2026-12-24",
			"yes",
			3,
			1,
			0,
			true,
			false,
			OPEN,
			DONE,
			[OPEN],
			[OPEN, DONE],
			{ time: false, start: "2026-03-29" },
			{ time: true, start: 1_700_000_000_000 },
		]);
	return (state: DbState): DbCommand => {
		const entries = [...state.entries.values()].sort((a, b) =>
			a.id < b.id ? -1 : 1,
		);
		const columns = state.schema.columns;
		const column = pick(columns)?.id ?? TEXT;
		const e = pick(entries)?.id ?? E1;
		const view = pick(state.schema.views)?.id ?? VIEW;
		const choice = pick(columns.filter((c) => c.options));
		const option = pick(choice?.options ?? [])?.id ?? OPEN;
		const type = pick([
			"text",
			"number",
			"checkbox",
			"date",
			"choice",
			"choices",
			"link",
		]) as string;
		const options = type.startsWith("choice")
			? { options: [{ id: fresh("o"), name: "hello", colour: "red" as const }] }
			: {};
		const index = Math.floor(next() * 5);
		const all: (() => DbCommand)[] = [
			() => ({ op: "entry.add", entry: entry(fresh("e"), { values: {} }) }),
			() => set(e, column, value()),
			() => set(e, column, value()),
			() => set(e, column, value()),
			() => set(e, "title", pick(["A", "B"])),
			() => ({
				op: "entry.move",
				entry: e,
				sort: orderBetween(pick(entries)?.sort ?? null, null),
			}),
			() => ({ op: "entry.delete", entry: e, at: 2000 }),
			() => ({ op: "entry.restore", entry: e }),
			() => ({ op: "entry.purge", entry: e }),
			() => ({
				op: "column.add",
				column: { id: fresh("c"), name: "New", type, ...options },
				index,
			}),
			() => ({
				op: "column.rename",
				column: next() < 0.2 ? "title" : column,
				name: "Other",
			}),
			() => ({
				op: "column.change",
				column: choice?.id ?? column,
				def: {
					...(choice ?? { id: column, name: "x", type: "text" }),
					name: "Changed",
				},
			}),
			() => ({ op: "column.delete", column }),
			() => ({ op: "column.move", column, index }),
			() => ({
				op: "column.changeType",
				column,
				to: { id: fresh("c"), name: "Typed", type, ...options },
			}),
			() => ({
				op: "option.add",
				column: choice?.id ?? column,
				option: { id: fresh("o"), name: "New", colour: "pink" },
				index,
			}),
			() => ({
				op: "option.change",
				column: choice?.id ?? column,
				option: { id: option, name: "Renamed", colour: "gray" },
			}),
			() => ({ op: "option.delete", column: choice?.id ?? column, option }),
			() => ({
				op: "option.move",
				column: choice?.id ?? column,
				option,
				index,
			}),
			() => ({
				op: "view.add",
				view: { id: fresh("v"), name: "B", kind: "board", groupBy: column },
				index,
			}),
			() => ({
				op: "view.change",
				view,
				patch: { name: "N", sorts: [{ column, dir: "desc" }], hidden: null },
			}),
			() => ({ op: "view.delete", view }),
			() => ({ op: "view.move", view, index }),
			() => ({
				op: "role.set",
				role: "reminder",
				value: next() < 0.5 ? null : { column },
			}),
			() => ({ op: "schema.restore", schema: schema() }),
		];
		return (pick(all) as () => DbCommand)();
	};
}

describe("random sequences", () => {
	it("apply then inverse gives the state before, for every command", () => {
		const seen = new Set<string>();
		for (let seed = 1; seed <= 200; seed++) {
			const generate = randomCommands(seed);
			let state = start();
			const history: { before: unknown; inverse: DbCommand }[] = [];
			for (let step = 0; step < 60; step++) {
				const command = generate(state);
				const input = snapshot(state);
				const copy = structuredClone(command);
				const result = applyCommand(state, command);
				expect(command).toEqual(copy);
				expect(snapshot(state)).toEqual(input);
				if (!result.ok) continue;
				seen.add(command.op);
				expect(applyCommand(state, command)).toMatchObject({ ok: true });
				expect(parseDbCommands([command, result.inverse]).ok, command.op).toBe(
					true,
				);
				const back = applyCommand(result.state, result.inverse);
				if (!back.ok)
					throw new Error(`seed ${seed} ${command.op}: ${back.message}`);
				expect(snapshot(back.state), `seed ${seed} ${command.op}`).toEqual(
					input,
				);
				// And the inverse of the inverse does it again.
				const again = applyCommand(back.state, back.inverse);
				if (!again.ok)
					throw new Error(`seed ${seed} redo ${command.op}: ${again.message}`);
				expect(
					snapshot(again.state),
					`seed ${seed} redo ${command.op}`,
				).toEqual(snapshot(result.state));
				history.push({ before: input, inverse: result.inverse });
				state = result.state;
			}
			// All of it back, last first.
			for (const step of history.reverse()) {
				state = must(state, step.inverse).state;
				expect(snapshot(state), `seed ${seed} unwind`).toEqual(step.before);
			}
		}
		// Every command but column.revertType, which only an undo makes (checked above as an inverse).
		expect(seen.size).toBe(22);
	}, 60_000);
});
