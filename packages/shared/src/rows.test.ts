import { describe, expect, test } from "vitest";
import { z } from "zod";
import { fitRow, rowsThatFit } from "./rows.js";

// One odd value must not take a whole list with it: a row is shown as far as it is valid, else it is left out and counted.

const Row = z.strictObject({
	name: z.string().max(5),
	size: z.number().int().nullable(),
	mounts: z.array(z.string()).optional(),
	ports: z.array(z.string().max(3)),
	labels: z.record(z.string(), z.string().max(3)),
});
const good = { name: "web", size: 1, ports: ["80"], labels: { a: "b" } };

describe("fitRow", () => {
	test("a good row comes back as it is", () => {
		expect(fitRow(Row, good)).toEqual(good);
	});

	test.each([
		["a number with a fraction becomes unknown", { size: 1.5 }, { size: null }],
		[
			"a bad entry of a list goes alone",
			{ ports: ["80", "too long", "81"] },
			{ ports: ["80", "81"] },
		],
		[
			"a bad entry of a map goes alone",
			{ labels: { a: "b", c: "too long" } },
			{ labels: { a: "b" } },
		],
		["a field nobody knows is dropped", { box: "local" }, {}],
		["an optional field that is no list goes", { mounts: 7 }, {}],
	])("%s", (_what, over, expected) => {
		expect(fitRow(Row, { ...good, ...over })).toEqual({ ...good, ...expected });
	});

	test.each([
		["a name that is too long", { ...good, name: "too long name" }],
		["a row without a name", { size: 1, ports: [], labels: {} }],
		["no object", "web"],
		["nothing", null],
	])("%s cannot be shown", (_what, row) => {
		expect(fitRow(Row, row)).toBeNull();
	});

	test("the rest of a list stays, and the rows left out are counted", () => {
		expect(rowsThatFit(Row, [good, "junk", { ...good, size: 2.5 }])).toEqual({
			rows: [good, { ...good, size: null }],
			leftOut: 1,
		});
	});

	test("the row given is not changed", () => {
		const row = { ...good, size: 1.5 };
		fitRow(Row, row);
		expect(row.size).toBe(1.5);
	});
});
