import { describe, expect, it } from "vitest";
import {
	jsonProblem,
	linkHref,
	NOTES_DB_LIMITS,
	parseDbSchema,
	utf8Length,
} from "./notes-db-types.js";

const col = (id: string, type: string, more: object = {}) => ({
	id,
	name: "Column",
	type,
	...more,
});
const schema = (more: object = {}) => ({
	titleName: "Name",
	columns: [],
	views: [],
	roles: {},
	...more,
});

describe("parseDbSchema", () => {
	it("keeps a column type it does not know, with all it carries", () => {
		const unknown = col("c00000000001", "rating", { stars: { max: 5 } });
		const result = parseDbSchema(schema({ columns: [unknown] }));
		expect(result.ok && result.value.columns[0]).toEqual(unknown);
	});

	it("keeps unknown view kinds and unknown keys", () => {
		const view = {
			id: "v00000000001",
			name: "Line",
			kind: "timeline",
			zoom: 3,
		};
		const result = parseDbSchema(schema({ views: [view], later: [1] }));
		expect(result.ok && result.value).toMatchObject({
			views: [view],
			later: [1],
		});
	});

	it("takes board, calendar, to-do list and the roles of milestone 3", () => {
		const columns = [
			col("c00000000001", "choice", {
				options: [{ id: "o00000000001", name: "Done", colour: "green" }],
			}),
			col("c00000000002", "date"),
			col("c00000000003", "text"),
		];
		const views = [
			{
				id: "v00000000001",
				name: "Board",
				kind: "board",
				groupBy: "c00000000001",
			},
			{
				id: "v00000000002",
				name: "Month",
				kind: "calendar",
				dateBy: "c00000000002",
				period: "month",
			},
			{ id: "v00000000003", name: "To-do", kind: "todo", showDone: false },
		];
		const roles = {
			done: { column: "c00000000001", option: "o00000000001" },
			due: { column: "c00000000002" },
			reminder: { column: "c00000000003" },
		};
		expect(parseDbSchema(schema({ columns, views, roles })).ok).toBe(true);
	});

	it.each([
		[
			"the same column id twice",
			[col("c00000000001", "text"), col("c00000000001", "number")],
		],
		["a bad id", [col("__proto__", "text")]],
		[
			"a name with a control character",
			[{ ...col("c00000000001", "text"), name: "a\u0007" }],
		],
		["a choice without options", [col("c00000000001", "choice")]],
		[
			"an option of a ninth colour",
			[
				col("c00000000001", "choice", {
					options: [{ id: "o00000000001", name: "a", colour: "brown" }],
				}),
			],
		],
		[
			"too many columns",
			Array.from({ length: NOTES_DB_LIMITS.columns + 1 }, (_, i) =>
				col(`c${String(i).padStart(11, "0")}`, "text"),
			),
		],
		[
			"too many options",
			[
				col("c00000000001", "choice", {
					options: Array.from({ length: 201 }, (_, i) => ({
						id: `o${String(i).padStart(11, "0")}`,
						name: "a",
						colour: "red",
					})),
				}),
			],
		],
	])("refuses %s", (_name, columns) => {
		const result = parseDbSchema(schema({ columns }));
		expect(result.ok).toBe(false);
	});

	it("refuses hostile JSON", () => {
		const proto = JSON.parse(
			'{"titleName":"Name","columns":[],"views":[],"roles":{},"x":{"__proto__":{"a":1}}}',
		);
		expect(parseDbSchema(proto).ok).toBe(false);
		let deep: unknown = 1;
		for (let i = 0; i < 100_000; i++) deep = [deep];
		expect(parseDbSchema(schema({ x: deep })).ok).toBe(false);
		expect(parseDbSchema(schema({ x: Number.NaN })).ok).toBe(false);
		expect(parseDbSchema(schema({ x: "a".repeat(20_001) })).ok).toBe(false);
		expect(parseDbSchema(null).ok).toBe(false);
	});
});

describe("jsonProblem", () => {
	it("passes plain data and stops at anything else", () => {
		expect(jsonProblem({ a: [1, "b", true, null, {}] })).toBeNull();
		for (const bad of [
			Number.POSITIVE_INFINITY,
			undefined,
			() => 1,
			new Date(),
			1n,
		])
			expect(jsonProblem({ a: bad })).not.toBeNull();
	});
});

describe("linkHref", () => {
	it("makes links of http, https and mailto only", () => {
		expect(linkHref("https://example.com/a")).toBe("https://example.com/a");
		expect(linkHref("HTTP://example.com")).toBe("http://example.com/");
		expect(linkHref("mailto:user@example.com")).toBe("mailto:user@example.com");
		expect(linkHref("example.com/tiles")).toBe("https://example.com/tiles");
		for (const bad of [
			"javascript:alert(1)",
			"  JavaScript:alert(1)",
			"java\tscript:alert(1)",
			"data:text/html,x",
			"file:///etc/passwd",
			"//example.com",
			"/path",
			"just words",
			"",
		])
			expect(linkHref(bad)).toBeNull();
	});
});

describe("utf8Length", () => {
	it("counts bytes", () => {
		for (const text of ["", "abc", "ä€", "😀x", "\ud800"])
			expect(utf8Length(text)).toBe(Buffer.from(text, "utf8").length);
	});
});

describe("utf8Length", () => {
	it.each([
		"",
		"plain\tlines\n",
		"Äpfel und Öl",
		"日本語 and 😀 mixed",
		"\ud800 a lone half \udc00 and \ud800a",
		"\u0000\u007f\u0080\u07ff\u0800\uffff",
	])("counts %j as UTF-8 does", (text) => {
		expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length);
	});
});
