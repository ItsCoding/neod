import { readFileSync } from "node:fs";
import { ICloudSummary } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { parseEvent } from "./events.js";
import { cleanName, cleanSummary } from "./summary.js";

const part = { items: 10, fresh: 2, bytes: 1000 };

describe("cleanSummary", () => {
	it("takes what the worker counted", () => {
		const raw = {
			photos: part,
			sharedLibrary: { items: 1, fresh: 0, bytes: 5 },
			hidden: { items: 3, fresh: 3, bytes: 30 },
			sharedAlbums: { albums: 2, items: 7, fresh: 1, bytes: 70 },
			albums: { count: 3, names: ["Trip", "Party", "Kids"] },
			favorites: 4,
			drive: {
				folders: 5,
				files: 20,
				fresh: 2,
				bytes: 2000,
				top: [
					{ name: "Docs", files: 15, bytes: 1500 },
					{ name: "", files: 5, bytes: 500 },
				],
				topCount: 2,
			},
		};
		const out = cleanSummary(raw);
		expect(out).toEqual(raw);
		expect(ICloudSummary.safeParse(out).success).toBe(true);
	});

	it("leaves out a part that is not there and never invents one", () => {
		expect(cleanSummary({ photos: part })).toEqual({ photos: part });
		expect(cleanSummary({})).toEqual({});
	});

	it("is nothing for what is not an object, and never throws", () => {
		for (const raw of [undefined, null, 3, "x", [], [1], true])
			expect(cleanSummary(raw)).toBeUndefined();
	});

	it("turns numbers that are not counts into 0 and drops what it does not know", () => {
		const out = cleanSummary({
			photos: { items: -1, fresh: 1.5, bytes: "9", extra: 1 },
			favorites: Number.NaN,
			sharedAlbums: { albums: 2 ** 60, items: Number.POSITIVE_INFINITY },
			unknown: { a: 1 },
			drive: 5,
		});
		expect(out).toEqual({
			photos: { items: 0, fresh: 0, bytes: 0 },
			favorites: 0,
			sharedAlbums: { albums: 0, items: 0, fresh: 0, bytes: 0 },
		});
	});

	it("shows names as plain text: no control characters, one line, at most 100 characters, 20 names, 20 folders", () => {
		const long = `${"é".repeat(150)}`;
		const out = cleanSummary({
			albums: {
				count: 30,
				names: [
					"a\u0000b\u001b[31m‮c\r\nd\te",
					long,
					"<script>alert(1)</script>",
					"",
					...Array.from({ length: 30 }, (_, n) => `Album ${n}`),
				],
			},
			drive: {
				folders: 1,
				files: 1,
				fresh: 0,
				bytes: 1,
				top: Array.from({ length: 30 }, (_, n) => ({
					name: `Folder ${n}`,
					files: 1,
					bytes: 1,
				})),
				topCount: 30,
			},
		});
		const names = out?.albums?.names ?? [];
		expect(names).toHaveLength(20);
		expect(names[0]).toBe("ab[31mc d e");
		expect(names[1]?.length).toBe(100);
		expect(names[2]).toBe("<script>alert(1)</script>");
		expect(names).not.toContain("");
		expect(out?.albums?.count).toBe(30);
		expect(out?.drive?.top).toHaveLength(20);
		expect(out?.drive?.topCount).toBe(30);
	});

	it("does not cut a character in half", () => {
		expect(cleanName("😀".repeat(80)).length).toBeLessThanOrEqual(100);
		expect(cleanName("😀".repeat(80))).toMatch(/^(?:😀)+$/u);
	});

	it("reads the done event the worker's own tests wrote", () => {
		const line = readFileSync(
			new URL(
				"../../../../../tests/icloud-worker/events.jsonl",
				import.meta.url,
			),
			"utf8",
		)
			.split("\n")
			.find((l) => l.includes('"event": "done"'));
		const event = parseEvent(line ?? "");
		expect(event?.event).toBe("done");
		const summary =
			event?.event === "done" ? cleanSummary(event.summary) : null;
		expect(summary?.photos).toEqual({ items: 1, fresh: 1, bytes: 6 });
		expect(summary?.drive?.top).toEqual([]);
	});

	it("an old worker says no summary: there is none", () => {
		const event = parseEvent(
			'{"event": "done", "totals": {"checked": 1, "downloaded": 1, "bytes": 6, "skipped": 0, "items": 1}, "versionsBytes": 0, "notes": []}',
		);
		expect(
			event?.event === "done" ? cleanSummary(event.summary) : 1,
		).toBeUndefined();
	});
});
