import { describe, expect, it } from "vitest";
import {
	mentionElement,
	mentionRefOf,
	NAMED_MAX,
	namedIn,
	thingCardElement,
} from "./notes-mentions.js";

const p = (...children: unknown[]) => ({ type: "p", children });
const machine = mentionElement(
	"machine",
	"0b1f7f7e-0000-4000-8000-000000000001",
	"build-vm",
);
const page = mentionElement("page", "abcdefghijkl", "Photo server");

describe("mentions as they are stored", () => {
	it("carry the marks an older editor goes by, and the name as their text", () => {
		expect(page).toEqual({
			type: "mention",
			neoInline: true,
			neoVoid: true,
			kind: "page",
			ref: "abcdefghijkl",
			children: [{ text: "Photo server" }],
		});
		expect(thingCardElement("stack", "s1", "photos")).toEqual({
			type: "thing_card",
			neoVoid: true,
			kind: "stack",
			ref: "s1",
			children: [{ text: "photos" }],
		});
	});

	it("are only read with a kind and an id that neod could have made", () => {
		expect(mentionRefOf(page)).toEqual({ kind: "page", ref: "abcdefghijkl" });
		for (const hostile of [
			{ ...page, ref: "../../settings" },
			{ ...page, ref: "javascript:alert(1)" },
			{ ...machine, kind: "__proto__" },
			{ ...machine, ref: "" },
			{ ...machine, ref: "a".repeat(201) },
			{ ...machine, ref: "a\nb" },
			{ ...machine, ref: 7 },
			{ type: "p", kind: "page", ref: "abcdefghijkl", children: [] },
		])
			expect(mentionRefOf(hostile)).toBeNull();
	});

	it("are found anywhere in a page, once each, with the line that names them", () => {
		const content = [
			p({ text: "Builds happen on " }, machine, { text: " and " }, machine),
			{
				type: "table",
				children: [
					{
						type: "tr",
						children: [{ type: "td", children: [p({ text: "see " }, page)] }],
					},
				],
			},
			thingCardElement("backup", "b1", "Photos nightly"),
		];
		expect(namedIn(content)).toEqual([
			{
				kind: "machine",
				ref: "0b1f7f7e-0000-4000-8000-000000000001",
				snippet: "Builds happen on build-vm and build-vm",
			},
			{ kind: "page", ref: "abcdefghijkl", snippet: "see Photo server" },
			{ kind: "backup", ref: "b1", snippet: "" },
		]);
	});

	it("cuts a long line, and survives a very deep page", () => {
		const long = p({ text: "x".repeat(500) }, page);
		expect(namedIn([long])[0]?.snippet.length).toBeLessThanOrEqual(141);
		let deep: unknown = p(page);
		for (let i = 0; i < 100_000; i++) deep = { type: "p", children: [deep] };
		expect(() => namedIn([deep])).not.toThrow();
		expect(namedIn("not a page" as never)).toEqual([]);
	});
});

describe("a page full of mentions", () => {
	it("reads a line once, however many it holds, and indexes a thousand", () => {
		const many = Array.from({ length: 10_000 }, (_, i) =>
			mentionElement("machine", `m-${i}`, "x"),
		);
		const started = performance.now();
		const found = namedIn([p(...many)]);
		expect(performance.now() - started).toBeLessThan(1000);
		expect(found).toHaveLength(NAMED_MAX);
		expect(NAMED_MAX).toBe(1000);
	});
});
