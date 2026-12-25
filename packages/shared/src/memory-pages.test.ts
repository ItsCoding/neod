import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
	fromAfterSplit,
	MEMORY_PARAGRAPH_MAX,
	MemoryPage,
	MemoryPageSettings,
	MemoryParagraph,
	MemoryRun,
	memoryPageKeyName,
	memoryTextHash,
	weakestLevel,
} from "./index.js";

const paragraph = {
	id: "g1",
	page: "p1",
	project: "pr1",
	text: "The site is built with make release.",
	links: [],
	level: "owner",
	outdated: false,
	facts: ["f1"],
	changedAt: 1,
};

describe("page settings", () => {
	test("page writing is off, at 02:00, $5, Sonnet, by default", () => {
		expect(MemoryPageSettings.parse({})).toEqual({
			on: false,
			at: "02:00",
			model: "claude-sonnet-5-5",
			limitUsd: 5,
			checkMine: true,
		});
	});

	test("an unknown field is refused", () => {
		expect(MemoryPageSettings.safeParse({ on: true, all: true }).success).toBe(
			false,
		);
	});

	test("a model without a price is refused", () => {
		expect(MemoryPageSettings.safeParse({ model: "x" }).success).toBe(false);
	});
});

describe("paragraphs", () => {
	test("a paragraph with a fact is accepted", () => {
		expect(MemoryParagraph.parse(paragraph)).toEqual(paragraph);
	});

	test("a paragraph without a fact is refused", () => {
		expect(MemoryParagraph.safeParse({ ...paragraph, facts: [] }).success).toBe(
			false,
		);
	});

	test("a paragraph is at most so long, counted as characters", () => {
		const long = (n: number) => ({ ...paragraph, text: "😀".repeat(n) });
		expect(MemoryParagraph.safeParse(long(MEMORY_PARAGRAPH_MAX)).success).toBe(
			true,
		);
		expect(
			MemoryParagraph.safeParse(long(MEMORY_PARAGRAPH_MAX + 1)).success,
		).toBe(false);
	});

	test("a page carries its version, for a change bound to what was shown", () => {
		const page = {
			id: "p1",
			noteId: "n1",
			kind: "project",
			project: "pr1",
			title: null,
			paragraphs: [paragraph],
			flags: [],
			removed: [],
			writtenAt: null,
			version: 3,
		};
		expect(MemoryPage.parse(page)).toEqual(page);
	});

	test("a run names why it ended, from a fixed list", () => {
		const run = {
			id: "r1",
			state: "failed",
			startedAt: 1,
			endedAt: 2,
			pages: 0,
			paragraphs: 0,
			costMicros: 0,
			reason: "limit",
		};
		expect(MemoryRun.parse(run)).toEqual(run);
		expect(MemoryRun.safeParse({ ...run, reason: "boom" }).success).toBe(false);
	});
});

describe("the weakest of the sources", () => {
	test("labels a paragraph", () => {
		expect(weakestLevel(["owner", "owner"])).toBe("owner");
		expect(weakestLevel(["owner", "said"])).toBe("said");
		expect(weakestLevel(["said", "seen", "owner"])).toBe("seen");
		expect(weakestLevel(["owner", "guess", "seen"])).toBe("guess");
		expect(weakestLevel([])).toBe("guess");
	});
});

describe("the hash of a text", () => {
	test("ignores double spaces and composed letters", () => {
		expect(memoryTextHash("  Café   is\nopen ")).toBe(
			memoryTextHash("Café is open"),
		);
		expect(memoryTextHash("Café is open")).not.toBe(
			memoryTextHash("Café is closed"),
		);
	});

	test("is SHA-256, the same in the browser and the server", () => {
		for (const text of ["", "abc", "a".repeat(200), "Grüße 😀 ".repeat(40)])
			expect(memoryTextHash(text)).toBe(
				createHash("sha256")
					.update(text.normalize("NFC").replace(/\s+/g, " ").trim())
					.digest("hex"),
			);
	});

	test("the key of a project's pages is its own", () => {
		expect(memoryPageKeyName("pr1")).toBe("memory/pages/pr1");
	});
});

describe("a split of a block the owner took over", () => {
	test("gives `from` only to a part that holds words then", () => {
		expect(fromAfterSplit("The shed is green.", "")).toEqual({
			before: true,
			after: false,
		});
		expect(fromAfterSplit(" \u200b", "The shed is green.")).toEqual({
			before: false,
			after: true,
		});
		expect(fromAfterSplit("The shed", "is green.")).toEqual({
			before: true,
			after: true,
		});
		expect(fromAfterSplit("", "")).toEqual({ before: false, after: false });
	});
});
