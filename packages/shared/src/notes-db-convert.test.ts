import { describe, expect, it } from "vitest";
import { applyCommand, dbState } from "./notes-db-apply.js";
import { convertValue, planTypeChange } from "./notes-db-convert.js";
import type { DbColumn, DbEntry, JsonValue } from "./notes-db-types.js";

const RED = "o00000000001";
const BLUE = "o00000000002";
const column = (type: string, more: Partial<DbColumn> = {}): DbColumn => ({
	id: "c00000000001",
	name: "Link",
	type,
	...more,
});
const options = [
	{ id: RED, name: "red", colour: "red" as const },
	{ id: BLUE, name: "blue", colour: "blue" as const },
];
const choice = column("choice", { options });
const choices = column("choices", { options });
const thing = { kind: "stack", id: "media", name: "media" };
const day = { time: false, start: "2026-12-24" };

describe("convertValue", () => {
	it.each<[DbColumn, DbColumn, JsonValue, JsonValue | undefined, boolean]>([
		[column("number"), column("text"), 1.5, "1.5", false],
		[column("text"), column("number"), " 1,5 ", 1.5, false],
		[column("text"), column("number"), "1.000,5", undefined, true],
		[column("text"), column("number"), "-12,5", -12.5, false],
		// three digits after it: a thousand or one and a bit, nobody can tell
		[column("text"), column("number"), "1,000", 1, true],
		[column("text"), column("number"), "1.234", 1.234, true],
		[column("text"), column("number"), "0049170", 49170, true],
		[column("text"), column("number"), "1.50", 1.5, true],
		[
			column("text"),
			column("number"),
			"12345678901234567890",
			Number("12345678901234567890"),
			true,
		],
		[column("text"), column("number"), "0x10", undefined, true],
		[column("text"), column("checkbox"), "Yes", true, false],
		[column("text"), column("checkbox"), "no", undefined, false],
		[column("text"), column("checkbox"), "maybe", undefined, true],
		[column("checkbox"), column("number"), true, 1, false],
		[column("checkbox"), column("text"), true, "Yes", false],
		[column("text"), column("date"), "2026-12-24", day, false],
		[
			column("text"),
			column("date"),
			"2026-12-24T10:00:00Z",
			{ time: true, start: Date.UTC(2026, 11, 24, 10) },
			false,
		],
		[column("text"), column("date"), "24.12.2026", undefined, true],
		[column("text"), column("date"), "2026-02-30", undefined, true],
		[column("text"), column("date"), "2026-02-30T10:00:00Z", undefined, true],
		[column("date"), column("text"), day, "2026-12-24", false],
		[column("date"), column("number"), day, undefined, true],
		[column("link"), column("number"), "example.com/tiles", undefined, true],
		[
			column("text"),
			column("link"),
			"https://example.com",
			"https://example.com",
			false,
		],
		[column("text"), column("link"), "javascript:alert(1)", undefined, true],
		[choice, choices, RED, [RED], false],
		[choices, choice, [RED, BLUE], RED, true],
		[choices, column("text"), [RED, BLUE], "red, blue", false],
		[column("text"), choices, "blue, red", [BLUE, RED], false],
		[column("text"), choices, "blue, green", [BLUE], true],
		[column("text"), choices, "blue, blue", [BLUE], true],
		[column("text"), choices, "blue, red,", [BLUE, RED], false],
		[
			column("choices", {
				options: [
					...options,
					{ id: "o00000000003", name: "red", colour: "red" },
				],
			}),
			column("choices", {
				options: [{ id: "o00000000009", name: "red", colour: "red" }],
			}),
			[RED, "o00000000003"],
			["o00000000009"],
			true,
		],
		[column("thing"), column("text"), thing, "media", true],
		[column("page"), column("text"), "p00000000001", undefined, true],
		[
			column("file"),
			column("text"),
			[{ fileId: "f00000000001", name: "a.pdf" }],
			"a.pdf",
			true,
		],
		[column("text"), column("file"), "a.pdf", undefined, true],
		[column("text"), column("thing"), "media", undefined, true],
	])("from %o to %o: %o", (from, to, value, expected, lost) => {
		expect(convertValue(from, { ...to, id: "c00000000002" }, value)).toEqual({
			value: expected,
			lost,
		});
	});
});

describe("planTypeChange", () => {
	const entry = (n: number, value?: JsonValue): DbEntry => ({
		id: `e0000000000${n}`,
		title: `Job ${n}`,
		values: value === undefined ? {} : { c00000000001: value },
		sort: `a${n}`,
		createdAt: 0,
		deletedAt: null,
		pageId: null,
	});
	const ids = () => {
		let n = 0;
		return () => `n${String(++n).padStart(11, "0")}`;
	};
	const state = (col: DbColumn, ...entries: DbEntry[]) =>
		dbState(
			{ titleName: "Name", columns: [col], views: [], roles: {} },
			entries,
		);

	it("lists what would be lost before anything changes", () => {
		const before = state(
			column("link"),
			entry(2, "example.com/timber"),
			entry(1, "example.com/tiles"),
			entry(3),
		);
		const plan = planTypeChange(
			before,
			"c00000000001",
			{ type: "number" },
			ids(),
		);
		if (!plan.ok) throw new Error(plan.message);
		expect(plan.filled).toBe(2);
		expect(plan.lost).toEqual([
			{
				entryId: "e00000000001",
				title: "Job 1",
				before: "example.com/tiles",
				after: "",
			},
			{
				entryId: "e00000000002",
				title: "Job 2",
				before: "example.com/timber",
				after: "",
			},
		]);
	});

	it("lists a number that would change, with the text as it was typed", () => {
		const before = state(
			column("text"),
			entry(1, "1,000"),
			entry(2, " 7,5 "),
			entry(3, "0049170"),
		);
		const plan = planTypeChange(
			before,
			"c00000000001",
			{ type: "number" },
			ids(),
		);
		if (!plan.ok) throw new Error(plan.message);
		expect(plan.lost.map((l) => [l.before, l.after])).toEqual([
			["1,000", "1"],
			["0049170", "49170"],
		]);
	});

	it("makes choices of the texts, the same way every time", () => {
		const before = state(
			column("text"),
			entry(1, "b"),
			entry(2, "a"),
			entry(3, "b"),
		);
		const plan = planTypeChange(
			before,
			"c00000000001",
			{ type: "choice" },
			ids(),
		);
		if (!plan.ok) throw new Error(plan.message);
		expect(plan.command.to.options?.map((o) => o.name)).toEqual(["b", "a"]);
		expect(plan.lost).toEqual([]);
		expect(
			planTypeChange(before, "c00000000001", { type: "choice" }, ids()),
		).toEqual(plan);
		const applied = applyCommand(before, plan.command);
		if (!applied.ok) throw new Error(applied.message);
		const [first] = plan.command.to.options ?? [];
		expect(
			applied.state.entries.get("e00000000003")?.values[plan.command.to.id],
		).toBe(first?.id);
	});

	it("says so when a column is gone or entries are missing", () => {
		const some = state(column("text"), entry(1, "a"));
		expect(
			planTypeChange(some, "c00000000009", { type: "number" }, ids()).ok,
		).toBe(false);
		const partial = { ...some, stats: { ...some.stats, total: 2 } };
		expect(
			planTypeChange(partial, "c00000000001", { type: "number" }, ids()).ok,
		).toBe(false);
	});
});
