import type { DbColumn, DbEntry, DbSchema, DbView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	addSort,
	copyView,
	moveBlocked,
	moveSort,
	newViewName,
	pickSort,
	prefill,
} from "./query";

const column = (
	id: string,
	name: string,
	type: string,
	more: Partial<DbColumn> = {},
): DbColumn => ({ id: id.padEnd(12, "a"), name, type, ...more });
const DONE = column("done", "Done", "checkbox");
const DUE = column("due", "Due", "date");
const STATUS = column("status", "Status", "choice", {
	options: [{ id: "ideaaaaaaaaa", name: "Idea", colour: "gray" }],
});
const AREA = column("area", "Area", "choices", {
	options: [{ id: "roofaaaaaaaa", name: "Roof", colour: "gray" }],
});
const COST = column("cost", "Cost", "number");
const NOTE = column("note", "Note", "text");
const schema: DbSchema = {
	titleName: "Name",
	columns: [DONE, DUE, STATUS, AREA, COST, NOTE],
	views: [],
	roles: {},
};
const view: DbView = { id: "viewaaaaaaaa", name: "Table", kind: "table" };
const entry = (id: string, sort: string) =>
	({ id, sort, title: id, values: {} }) as unknown as DbEntry;
const rows = [entry("a", "1"), entry("b", "2"), entry("c", "3")];
const sorted = (to: number, id: string, more = false) => {
	const sort = moveSort(rows, id, to, more);
	if (sort === null) return null;
	return rows
		.map((r) => (r.id === id ? { ...r, sort } : r))
		.sort((x, y) => (x.sort < y.sort ? -1 : 1))
		.map((r) => r.id);
};

describe("moving an entry by hand", () => {
	it("puts it at the asked place", () => {
		expect(sorted(0, "c")).toEqual(["c", "a", "b"]);
		expect(sorted(2, "a")).toEqual(["b", "c", "a"]);
		expect(sorted(1, "c")).toEqual(["a", "c", "b"]);
	});

	it("does nothing where it already is or out of the list", () => {
		expect(moveSort(rows, "a", 0, false)).toBeNull();
		expect(moveSort(rows, "a", -1, false)).toBeNull();
		expect(moveSort(rows, "c", 3, false)).toBeNull();
		expect(moveSort(rows, "x", 1, false)).toBeNull();
	});

	it("does not move past the last loaded entry while there are more", () => {
		expect(moveSort(rows, "a", 2, true)).toBeNull();
		expect(moveSort(rows, "a", 1, true)).not.toBeNull();
	});

	it("is not possible with a sort or a grouping, and says so", () => {
		expect(moveBlocked(schema, view, undefined)).toBeNull();
		expect(moveBlocked(schema, view, [])).toBeNull();
		expect(moveBlocked(schema, view, [{ column: DUE.id, dir: "asc" }])).toBe(
			"Sorted by Due, so entries cannot be moved by hand.",
		);
		expect(
			moveBlocked(schema, { ...view, groupBy: STATUS.id }, undefined),
		).toBe("Grouped by Status, so entries cannot be moved by hand.");
		// A sort on a column that is gone sorts nothing.
		expect(
			moveBlocked(schema, view, [{ column: "goneaaaaaaaa", dir: "asc" }]),
		).toBeNull();
	});
});

describe("a new entry in a filtered view", () => {
	const filter = (
		conditions: { column: string; op: string; value?: unknown }[],
		match: "all" | "any" = "all",
	) => ({ match, conditions });

	it("gets the values the filter asks for", () => {
		expect(
			prefill(
				schema,
				filter([
					{ column: DONE.id, op: "is", value: true },
					{ column: DUE.id, op: "today" },
					{ column: STATUS.id, op: "is", value: "ideaaaaaaaaa" },
					{ column: AREA.id, op: "contains", value: "roofaaaaaaaa" },
					{ column: COST.id, op: "is", value: 5 },
					{ column: NOTE.id, op: "is", value: "x" },
				]),
				"2026-12-24",
			),
		).toEqual({
			[DONE.id]: true,
			[DUE.id]: { time: false, start: "2026-12-24" },
			[STATUS.id]: "ideaaaaaaaaa",
			[AREA.id]: ["roofaaaaaaaa"],
			[COST.id]: 5,
			[NOTE.id]: "x",
		});
	});

	it("gets nothing that cannot be given, and only one of several ways", () => {
		expect(
			prefill(
				schema,
				filter([
					{ column: DONE.id, op: "is", value: false },
					{ column: STATUS.id, op: "is", value: "goneaaaaaaaa" },
					{ column: COST.id, op: "gt", value: 5 },
					{ column: "goneaaaaaaaa", op: "is", value: "x" },
				]),
				"2026-12-24",
			),
		).toEqual({});
		expect(
			prefill(
				schema,
				filter(
					[
						{ column: COST.id, op: "is", value: 1 },
						{ column: NOTE.id, op: "is", value: "x" },
					],
					"any",
				),
				"2026-12-24",
			),
		).toEqual({ [COST.id]: 1 });
		expect(prefill(schema, undefined, "2026-12-24")).toEqual({});
	});
});

describe("picking a sort", () => {
	const due = { column: DUE.id, dir: "asc" as const };

	it("sorts by it, and turns round when picked again", () => {
		expect(pickSort([], DUE.id)).toEqual([due]);
		expect(pickSort([due], DUE.id)).toEqual([{ ...due, dir: "desc" }]);
		expect(pickSort([due], COST.id)).toEqual([{ column: COST.id, dir: "asc" }]);
	});

	it("adds a further one, five at most", () => {
		expect(addSort([due], COST.id)).toEqual([
			due,
			{ column: COST.id, dir: "asc" },
		]);
		const five = ["a", "b", "c", "d", "e"].map((column) => ({
			column,
			dir: "asc" as const,
		}));
		expect(addSort(five, COST.id)).toBe(five);
	});
});

describe("views", () => {
	it("names a new one and a copy so that no two look the same", () => {
		expect(newViewName([view], "Table")).toBe("Table 2");
		expect(newViewName([], "Table")).toBe("Table");
		const copy = copyView(
			[view],
			{ ...view, hidden: ["title"], later: 1 },
			"copyaaaaaaaa",
		);
		expect(copy).toEqual({
			id: "copyaaaaaaaa",
			name: "Table copy",
			kind: "table",
			hidden: ["title"],
			later: 1,
		});
		expect(
			copyView([view], { ...view, name: "x".repeat(100) }, "copyaaaaaaaa").name
				.length,
		).toBeLessThanOrEqual(100);
	});
});
