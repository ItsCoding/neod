import type { MemoryConversation, MemorySearchConversation } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { computer, conversation, NOW, part, project, row } from "./fixtures";
import {
	computerState,
	groupRows,
	loadAround,
	loadRange,
	matchCount,
	matchNumbers,
	parseChange,
	readNames,
	sinceFor,
	summarize,
} from "./model";

const names = new Map([
	["d-laptop", "laptop"],
	["d-mini", "mini-pc"],
]);

describe("what a project says in the list", () => {
	test("waiting wins over every other answer, and the others are named", () => {
		const summary = summarize(
			project({
				computers: [
					part({ answer: "yes" }),
					part({ device: "d-mini", answer: null }),
				],
			}),
			names,
		);
		expect(summary.main).toBe("waiting");
		expect(summary.note).toBe("Yes on laptop");
		expect(summary.computers).toEqual(["laptop", "mini-pc"]);
	});

	test("yes before only facts before no; a later answer still waits", () => {
		const main = (a: "yes" | "facts" | "no", b: "yes" | "facts" | "no") =>
			summarize(
				project({
					computers: [
						part({ answer: a }),
						part({ device: "d-mini", answer: b }),
					],
				}),
				names,
			).main;
		expect(main("no", "facts")).toBe("facts");
		expect(main("facts", "yes")).toBe("yes");
		expect(
			summarize(project({ computers: [part({ answer: "later" })] }), names)
				.main,
		).toBe("waiting");
	});

	test("a computer that is not known any more has a plain name", () => {
		expect(
			summarize(project({ computers: [part({ device: "gone" })] }), names)
				.computers,
		).toEqual(["a removed computer"]);
	});
});

describe("a computer's state", () => {
	test("connected, or not seen for days", () => {
		expect(computerState(computer(), NOW)).toEqual({
			warn: false,
			text: "Connected",
		});
		expect(
			computerState(computer({ lastSeenAt: NOW - 3 * 86_400_000 }), NOW),
		).toEqual({ warn: true, text: "Not seen for 3 days" });
	});
});

describe("a file change", () => {
	test("old lines are removed lines, new lines are added ones", () => {
		const change = parseChange(
			"--- before\na\nb\n+++ after\nc\n--- before\nd\n+++ after\ne\nf",
		);
		expect(change.lines).toEqual([
			{ kind: "del", text: "a" },
			{ kind: "del", text: "b" },
			{ kind: "add", text: "c" },
			{ kind: "del", text: "d" },
			{ kind: "add", text: "e" },
			{ kind: "add", text: "f" },
		]);
		expect([change.added, change.removed]).toEqual([3, 3]);
	});

	test("a written file is all new", () => {
		const change = parseChange("one\ntwo\n");
		expect(change.lines.map((l) => l.kind)).toEqual(["add", "add"]);
		expect([change.added, change.removed]).toEqual([2, 0]);
	});
});

describe("files that were only read", () => {
	test("the file, several files, a search and a web address", () => {
		const read = (text: string, file?: string) =>
			readNames(row(1, { kind: "read", text, file }));
		expect(read("", "a.ts")).toEqual(["a.ts"]);
		expect(read("a.ts\nb.ts", "a.ts")).toEqual(["a.ts", "b.ts"]);
		expect(read("Grep: total", "src")).toEqual(["Grep: total", "src"]);
		expect(read("rg -n total src", "src")).toEqual(["rg -n total src"]);
		expect(read("WebFetch: https://example.com/a")).toEqual([
			"WebFetch: https://example.com/a",
		]);
	});

	test("reads one after the other stand in one line", () => {
		const items = groupRows([
			row(1),
			row(2, { kind: "read", text: "", file: "a.ts" }),
			row(3, { kind: "read", text: "", file: "b.ts" }),
			row(4, { kind: "answer" }),
		]);
		expect(
			items.map((i) =>
				i.type === "read"
					? `read ${i.rows.map((r) => r.number).join("+")}`
					: i.row.number,
			),
		).toEqual([1, "read 2+3", 4]);
	});
});

describe("a long conversation", () => {
	// Pages of `size` rows of a conversation of `total` rows, as the server gives them.
	const pages = (total: number, size: number) => {
		const asked: number[] = [];
		const fetch = async (from: number): Promise<MemoryConversation> => {
			asked.push(from);
			const numbers = Array.from(
				{ length: Math.max(0, Math.min(size, total - from + 1)) },
				(_, i) => from + i,
			);
			const next = from + numbers.length;
			return conversation(
				numbers.map((n) => row(n)),
				{ next: next <= total ? next : null },
			);
		};
		return { fetch, asked };
	};
	const numbers = (c: MemoryConversation) => c.rows.map((r) => r.number);

	test("opens a little before the found place", async () => {
		const { fetch, asked } = pages(1000, 200);
		const page = await loadAround(fetch, 500);
		expect(asked).toEqual([470]);
		expect(numbers(page)).toContain(500);
		expect(await loadAround(pages(1000, 200).fetch, 3)).toMatchObject({
			rows: expect.arrayContaining([expect.objectContaining({ number: 1 })]),
		});
	});

	test("a page cut short before the found place is asked again from it", async () => {
		// the server ends a page early when the rows are large
		const { fetch, asked } = pages(1000, 10);
		const page = await loadAround(fetch, 500);
		expect(asked).toEqual([470, 500]);
		expect(numbers(page)[0]).toBe(500);
	});

	test("the part before has no gap, however short the pages are", async () => {
		const { fetch } = pages(1000, 30);
		const before = await loadRange(fetch, 301, 500);
		expect(numbers(before)).toEqual(
			Array.from({ length: 199 }, (_, i) => 301 + i),
		);
	});
});

describe("search", () => {
	const passage = (number: number) => ({
		address: `s-pdf/${number}`,
		kind: "message" as const,
		text: "x",
		marks: [],
	});
	const found: MemorySearchConversation = {
		session: "s-pdf",
		title: "t",
		project: "p-invoice",
		device: "d-laptop",
		at: NOW,
		best: passage(9),
		more: [passage(3), passage(14)],
	};

	test("counts the matches and walks them in the order of the conversation", () => {
		expect(matchCount([found, { ...found, more: [] }])).toBe(4);
		expect(matchNumbers(found)).toEqual([3, 9, 14]);
	});

	test("a time filter starts that many days back", () => {
		expect(sinceFor("", NOW)).toBeUndefined();
		expect(sinceFor("7", NOW)).toBe(NOW - 7 * 86_400_000);
	});
});
