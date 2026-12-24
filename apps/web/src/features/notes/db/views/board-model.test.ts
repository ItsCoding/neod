import {
	type DbColumn,
	type DbEntry,
	type DbSchema,
	orderBetween,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	type BoardRead,
	boardColumn,
	dropCommands,
	groupsNow,
	newCardValues,
	statusColumn,
	withEmptyTarget,
} from "./board-model";

const option = (id: string, name: string) => ({
	id,
	name,
	colour: "gray" as const,
});
const status: DbColumn = {
	id: "status000001",
	name: "Status",
	type: "choice",
	options: [option("idea00000001", "Idea"), option("done00000001", "Done")],
};
const area: DbColumn = {
	id: "area00000001",
	name: "Area",
	type: "choices",
	options: [
		option("roof00000001", "Roof"),
		option("hall00000001", "Hall"),
		option("yard00000001", "Yard"),
	],
};
const paid: DbColumn = { id: "paid00000001", name: "Paid", type: "checkbox" };
const note: DbColumn = { id: "note00000001", name: "Note", type: "text" };
const schema: DbSchema = {
	titleName: "Name",
	columns: [status, area, paid, note],
	views: [],
	roles: {},
};
const ctx = { timeZone: "UTC", now: 0 };

let n = 0;
let last: string | null = null;
const entry = (title: string, values: DbEntry["values"] = {}): DbEntry => {
	last = orderBetween(last, null);
	return {
		id: `e${String(++n).padStart(11, "0")}`,
		title,
		values,
		sort: last,
		createdAt: 1,
		deletedAt: null,
		pageId: null,
	};
};
const titles = (groups: ReturnType<typeof groupsNow>) =>
	groups.map((g) => [g.name, g.count, g.entries.map((e) => e.title)]);

describe("the column of a board", () => {
	it("says what is wrong with it", () => {
		const view = { id: "view00000001", name: "B", kind: "board" };
		expect(boardColumn(schema, { ...view, groupBy: status.id })).toEqual({
			column: status,
		});
		expect(boardColumn(schema, view)).toEqual({ problem: "none" });
		expect(boardColumn(schema, { ...view, groupBy: "gone00000001" })).toEqual({
			problem: "gone",
		});
		expect(boardColumn(schema, { ...view, groupBy: note.id })).toEqual({
			problem: "type",
			column: note,
		});
	});
});

describe("the groups of a board", () => {
	const a = entry("a", { [status.id]: "idea00000001" });
	const b = entry("b");
	const c = entry("c", { [status.id]: "idea00000001", [paid.id]: true });

	it("shows the choices in their order, and those without a choice first when there are any", () => {
		expect(
			titles(
				groupsNow({ schema, column: status, rows: [a, b, c], sorts: [], ctx }),
			),
		).toEqual([
			["No Status", 1, ["b"]],
			["Idea", 2, ["a", "c"]],
			["Done", 0, []],
		]);
		expect(
			titles(
				groupsNow({ schema, column: status, rows: [a], sorts: [], ctx }),
			).map((g) => g[0]),
		).toEqual(["Idea", "Done"]);
	});

	it("adds the empty group for those without a value at the end, as a place to drop", () => {
		const groups = groupsNow({
			schema,
			column: status,
			rows: [a],
			sorts: [],
			ctx,
		});
		expect(titles(withEmptyTarget(groups, status)).at(-1)).toEqual([
			"No Status",
			0,
			[],
		]);
		expect(withEmptyTarget(groups, status).slice(0, -1)).toEqual(groups);
		// One that stands already stays where it is.
		const all = groupsNow({
			schema,
			column: status,
			rows: [b],
			ctx,
			sorts: [],
		});
		expect(withEmptyTarget(all, status)).toBe(all);
		// A tick: its empty group, also when empty groups are hidden.
		const ticks = groupsNow({
			schema,
			column: paid,
			rows: [entry("p", { [paid.id]: true })],
			sorts: [],
			ctx,
			hideEmpty: true,
		});
		expect(withEmptyTarget(ticks, paid).map((g) => g.name)).toEqual([
			"Paid",
			"No Paid",
		]);
	});

	it("has both groups of a tick", () => {
		expect(
			titles(groupsNow({ schema, column: paid, rows: [a, c], sorts: [], ctx })),
		).toEqual([
			["No Paid", 1, ["a"]],
			["Paid", 1, ["c"]],
		]);
	});

	it("puts an entry with two choices into both", () => {
		const two = entry("two", { [area.id]: ["hall00000001", "roof00000001"] });
		expect(
			titles(groupsNow({ schema, column: area, rows: [two], sorts: [], ctx })),
		).toEqual([
			["Roof", 1, ["two"]],
			["Hall", 1, ["two"]],
			["Yard", 0, []],
		]);
	});

	it("keeps the view's sort inside a group", () => {
		const groups = groupsNow({
			schema,
			column: status,
			rows: [a, c],
			sorts: [{ column: "title", dir: "desc" }],
			ctx,
		});
		expect(groups[0]?.entries.map((e) => e.title)).toEqual(["c", "a"]);
	});

	it("counts what neod counted, moved by what changed since it was read", () => {
		const read: BoardRead = {
			column: status.id,
			groups: [
				{
					key: null,
					count: 0,
					next: null,
					ids: new Set(),
				},
				{
					key: "idea00000001",
					count: 70,
					next: "more",
					ids: new Set([a.id]),
				},
				{ key: "done00000001", count: 0, next: null, ids: new Set() },
			],
			keys: new Map([
				[a.id, ["idea00000001"]],
				// Read in another group's page only: it is past the 50 read of "Idea".
				[c.id, ["idea00000001"]],
			]),
		};
		const before = groupsNow({
			schema,
			column: status,
			rows: [a, c],
			read,
			sorts: [],
			ctx,
		});
		expect(titles(before)).toEqual([
			["Idea", 70, ["a"]],
			["Done", 0, []],
		]);
		expect(before[0]?.more).toBe(true);
		const moved = { ...a, values: { [status.id]: "done00000001" } };
		expect(
			titles(
				groupsNow({
					schema,
					column: status,
					rows: [moved, c],
					read,
					sorts: [],
					ctx,
				}),
			),
		).toEqual([
			["Idea", 69, []],
			["Done", 1, ["a"]],
		]);
		// Gone altogether (deleted here or elsewhere).
		expect(
			groupsNow({
				schema,
				column: status,
				rows: [c],
				read,
				sorts: [],
				ctx,
			})[0]?.count,
		).toBe(69);
	});
});

describe("dropping a card", () => {
	const [a, b, c] = [entry("a"), entry("b"), entry("c")];
	const base = { schema, sorted: false, more: false };

	it("sets the value and the place in one change", () => {
		const commands = dropCommands({
			...base,
			column: status,
			entry: a,
			from: null,
			to: "idea00000001",
			cards: [b, c],
			index: 1,
		});
		expect(commands[0]).toEqual({
			op: "entry.set",
			entry: a.id,
			column: status.id,
			value: "idea00000001",
		});
		const move = commands[1] as { op: string; sort: string };
		expect(move.op).toBe("entry.move");
		expect(move.sort > b.sort && move.sort < c.sort).toBe(true);
	});

	it("only changes the order inside a group, and nothing when it stays where it is", () => {
		const commands = dropCommands({
			...base,
			column: status,
			entry: c,
			from: null,
			to: null,
			cards: [a, b, c],
			index: 0,
		});
		expect(commands).toHaveLength(1);
		expect((commands[0] as { sort: string }).sort < a.sort).toBe(true);
		expect(
			dropCommands({
				...base,
				column: status,
				entry: b,
				from: null,
				to: null,
				cards: [a, b, c],
				index: 1,
			}),
		).toEqual([]);
	});

	it("leaves the order alone in a sorted view", () => {
		expect(
			dropCommands({
				...base,
				sorted: true,
				column: status,
				entry: a,
				from: null,
				to: "done00000001",
				cards: [b, c],
				index: 0,
			}),
		).toEqual([
			{
				op: "entry.set",
				entry: a.id,
				column: status.id,
				value: "done00000001",
			},
		]);
	});

	it("lands right after the last one read when more are not read", () => {
		const [, move] = dropCommands({
			...base,
			more: true,
			column: status,
			entry: a,
			from: null,
			to: "idea00000001",
			cards: [b],
			index: 1,
		});
		const sort = (move as { sort: string }).sort;
		expect(sort > b.sort && sort < `${b.sort}1`).toBe(true);
	});

	it("replaces only the choice it was taken from", () => {
		const two = entry("two", { [area.id]: ["roof00000001", "hall00000001"] });
		const drop = (from: string | null, to: string | null) =>
			dropCommands({
				...base,
				column: area,
				entry: two,
				from,
				to,
				cards: [],
				index: 0,
			})[0] as { value: unknown };
		expect(drop("roof00000001", "yard00000001").value).toEqual([
			"yard00000001",
			"hall00000001",
		]);
		expect(drop("roof00000001", "hall00000001").value).toEqual([
			"hall00000001",
		]);
		expect(drop("roof00000001", null).value).toEqual(["hall00000001"]);
	});

	it("ticks and unticks", () => {
		const set = (from: string, to: string) =>
			dropCommands({
				...base,
				column: paid,
				entry: a,
				from,
				to,
				cards: [],
				index: 0,
			})[0] as { value: unknown };
		expect(set("false", "true").value).toBe(true);
		expect(set("true", "false").value).toBe(null);
	});
});

describe("a new card", () => {
	const filter = {
		match: "all" as const,
		conditions: [
			{ column: area.id, op: "contains", value: "yard00000001" },
			{ column: paid.id, op: "is", value: true },
		],
	};

	it("gets its group's value and what the filter asks for", () => {
		expect(
			newCardValues(schema, area, "roof00000001", [filter], "2026-12-24"),
		).toEqual({
			[area.id]: ["yard00000001", "roof00000001"],
			[paid.id]: true,
		});
		expect(
			newCardValues(schema, status, "done00000001", [filter], "2026-12-24"),
		).toEqual({
			[status.id]: "done00000001",
			[area.id]: ["yard00000001"],
			[paid.id]: true,
		});
		// The group wins over the filter.
		expect(
			newCardValues(schema, paid, "false", [filter], "2026-12-24"),
		).toEqual({ [area.id]: ["yard00000001"] });
		expect(newCardValues(schema, area, null, [filter], "2026-12-24")).toEqual({
			[paid.id]: true,
		});
	});
});

describe("a status column to start with", () => {
	it("has three choices and a free name", () => {
		let i = 0;
		const id = () => `n${String(++i).padStart(11, "0")}`;
		const added = statusColumn(schema, id);
		expect(added.name).toBe("Status 2");
		expect(added.type).toBe("choice");
		expect(added.options?.map((o) => o.name)).toEqual([
			"To do",
			"Doing",
			"Done",
		]);
	});
});
