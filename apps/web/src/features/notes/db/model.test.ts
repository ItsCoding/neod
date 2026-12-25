import type { DbColumn, DbSchema, DbView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { formatShortDate, formatTime } from "@/lib/format";
import {
	conditionLabel,
	dateLabel,
	dateTone,
	moveCell,
	operatorsFor,
	parseNumberInput,
	sortLabel,
	sumChoices,
	sumLabel,
	typeInfo,
	viewColumns,
} from "./model";

const columns: DbColumn[] = [
	{
		id: "statusaaaaaa",
		name: "Status",
		type: "choice",
		options: [{ id: "doneaaaaaaaa", name: "Done", colour: "green" }],
	},
	{ id: "costaaaaaaaa", name: "Cost €", type: "number" },
	{ id: "dueaaaaaaaaa", name: "Due", type: "date" },
	{ id: "laternewaaaa", name: "Later", type: "relation" },
];
const view: DbView = { id: "viewaaaaaaaa", name: "Table", kind: "table" };
const schema: DbSchema = {
	titleName: "Name",
	columns,
	views: [view],
	roles: {},
};
const names = (list: { name: string }[]) => list.map((c) => c.name);

describe("the columns of a view", () => {
	it("shows the title first and then the columns of the database", () => {
		expect(names(viewColumns(schema, view))).toEqual([
			"Name",
			"Status",
			"Cost €",
			"Due",
			"Later",
		]);
	});

	it("follows the view's order, leaves hidden ones out and ignores gone ones", () => {
		const own = {
			...view,
			order: ["dueaaaaaaaaa", "goneaaaaaaaa", "title"],
			hidden: ["costaaaaaaaa", "title"],
		};
		expect(names(viewColumns(schema, own))).toEqual([
			"Name",
			"Due",
			"Status",
			"Later",
		]);
	});

	it("takes the widths of the view, with a default by type", () => {
		const own = { ...view, widths: { title: 300 } };
		const [title, status] = viewColumns(schema, own);
		expect(title?.width).toBe(300);
		expect(status?.width).toBeGreaterThan(50);
	});
});

describe("dates", () => {
	const today = "2026-12-24";
	const zone = "Asia/Kolkata";

	const short = (day: string) => formatShortDate(new Date(`${day}T12:00:00`));

	it("writes a day short, with the year when it is another one", () => {
		expect(dateLabel({ time: false, start: "2026-12-29" }, today, zone)).toBe(
			short("2026-12-29"),
		);
		expect(
			dateLabel({ time: false, start: "2027-01-09" }, today, zone),
		).toContain("2027");
	});

	it("writes a time and an end", () => {
		// 09:05 on the 29th in Kolkata.
		const at = Date.parse("2026-12-29T03:35:00Z");
		expect(dateLabel({ time: true, start: at }, today, zone)).toBe(
			`${short("2026-12-29")} ${formatTime(at, zone)}`,
		);
		expect(
			dateLabel(
				{ time: false, start: "2026-12-29", end: "2026-12-31" },
				today,
				zone,
			),
		).toBe(`${short("2026-12-29")} – ${short("2026-12-31")}`);
	});

	it("marks a past day and today", () => {
		expect(dateTone({ time: false, start: "2026-12-22" }, today, zone)).toBe(
			"late",
		);
		expect(dateTone({ time: false, start: today }, today, zone)).toBe("today");
		expect(dateTone({ time: false, start: "2026-12-25" }, today, zone)).toBe(
			"",
		);
		expect(
			dateTone(
				{ time: false, start: "2026-12-22", end: "2026-12-26" },
				today,
				zone,
			),
		).toBe("today");
	});
});

describe("a typed number", () => {
	it("takes a comma or a point, and empty", () => {
		expect(parseNumberInput("1,5")).toEqual({ ok: true, value: 1.5 });
		expect(parseNumberInput(" -20 ")).toEqual({ ok: true, value: -20 });
		expect(parseNumberInput("")).toEqual({ ok: true, value: undefined });
	});

	it("refuses anything else", () => {
		expect(parseNumberInput("12 €")).toEqual({ ok: false });
		expect(parseNumberInput("1e999")).toEqual({ ok: false });
		expect(parseNumberInput("0x10")).toEqual({ ok: false });
	});
});

describe("words for filter, sort and sums", () => {
	it("says a condition in words", () => {
		expect(
			conditionLabel(schema, {
				column: "statusaaaaaa",
				op: "isNot",
				value: "doneaaaaaaaa",
			}),
		).toBe("Status is not Done");
		expect(
			conditionLabel(schema, {
				column: "title",
				op: "contains",
				value: "roof",
			}),
		).toBe("Name contains roof");
		expect(
			conditionLabel(schema, { column: "dueaaaaaaaaa", op: "overdue" }),
		).toBe("Due is overdue");
		expect(
			conditionLabel(schema, { column: "goneaaaaaaaa", op: "empty" }),
		).toBeNull();
	});

	it("offers operators that fit the type", () => {
		const ops = (type: string) => operatorsFor(type).map((o) => o.op);
		expect(ops("checkbox")).toEqual(["is"]);
		expect(ops("choice")).toContain("isNot");
		expect(ops("choices")).toContain("contains");
		expect(ops("number")).toContain("gte");
		expect(ops("relation")).toEqual(["empty", "notEmpty"]);
	});

	it("says the order", () => {
		expect(sortLabel(schema, { column: "dueaaaaaaaaa", dir: "asc" })).toBe(
			"Due, first to last",
		);
		expect(sortLabel(schema, { column: "title", dir: "desc" })).toBe(
			"Name, last to first",
		);
	});

	it("offers sums by type and writes them", () => {
		expect(sumChoices("number").map((c) => c.fn)).toContain("sum");
		expect(sumChoices("checkbox").map((c) => c.fn)).toContain("checked");
		expect(sumChoices("text").map((c) => c.fn)).not.toContain("sum");
		expect(sumLabel("count", 11)).toEqual({ label: "Count", value: "11" });
		expect(sumLabel("sum", 812460)).toEqual({
			label: "Sum",
			value: "812,460",
		});
		expect(sumLabel("checked", 3)).toEqual({ label: "", value: "3 ✓" });
	});
});

describe("moving in the grid", () => {
	const size = { rows: 3, cols: 4 };
	const at = { row: 1, col: 1 };

	it("goes one cell with an arrow and stops at the edges", () => {
		expect(moveCell(at, "ArrowRight", false, size)).toEqual({ row: 1, col: 2 });
		expect(moveCell({ row: 0, col: 0 }, "ArrowUp", false, size)).toEqual({
			row: 0,
			col: 0,
		});
		expect(moveCell({ row: 2, col: 3 }, "ArrowDown", false, size)).toEqual({
			row: 2,
			col: 3,
		});
	});

	it("goes to the ends of the row, or of the grid with Ctrl", () => {
		expect(moveCell(at, "Home", false, size)).toEqual({ row: 1, col: 0 });
		expect(moveCell(at, "End", false, size)).toEqual({ row: 1, col: 3 });
		expect(moveCell(at, "Home", true, size)).toEqual({ row: 0, col: 0 });
		expect(moveCell(at, "End", true, size)).toEqual({ row: 2, col: 3 });
	});

	it("says nothing about other keys", () => {
		expect(moveCell(at, "a", false, size)).toBeNull();
	});
});

describe("a reminder column", () => {
	const column: DbColumn = {
		id: "remindaaaaaa",
		name: "Reminder",
		type: "reminder",
	};
	const with_: DbSchema = { ...schema, columns: [column] };

	it("has a name and an icon, and filters for a reminder or a repeat", () => {
		expect(typeInfo("reminder")).toEqual({ label: "Reminder", icon: "bell" });
		expect(operatorsFor("reminder").map((o) => [o.op, o.label])).toEqual([
			["is", "has"],
			["isNot", "does not have"],
			["empty", "is empty"],
			["notEmpty", "is filled in"],
		]);
		const label = (op: string, value: string) =>
			conditionLabel(with_, { column: column.id, op, value });
		expect(label("is", "reminder")).toBe("Reminder has a reminder");
		expect(label("isNot", "repeat")).toBe("Reminder does not have a repeat");
	});
});
