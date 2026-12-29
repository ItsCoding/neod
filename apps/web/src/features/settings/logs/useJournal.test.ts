import type { JournalEntry, JournalPage } from "@neo/shared";
import { journalWindowProblem } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	argsOf,
	firstView,
	goesOn,
	type JournalFilter,
	LINES_MAX,
	withNewer,
	withOlder,
} from "./useJournal";

const NOW = Date.UTC(2026, 11, 29, 12);
const filter: JournalFilter = {
	source: "neo-all",
	priority: 4,
	time: "24h",
	search: "",
};
const lines = (n: number) =>
	Array.from({ length: n }, () => ({}) as JournalEntry);
const page = (n: number, more: Partial<JournalPage> = {}): JournalPage => ({
	entries: lines(n),
	more: false,
	stopped: null,
	lookedTo: null,
	older: "older",
	newer: "newer",
	own: 0,
	...more,
});
const args = argsOf(filter, NOW);

describe("what is asked", () => {
	it("counts a stretch from the first reading, and names a start or two moments as they are", () => {
		expect(args).toEqual({
			source: "neo-all",
			priority: 4,
			limit: 200,
			since: NOW / 1000 - 86_400,
		});
		expect(argsOf({ ...filter, time: "previous" }, NOW)).toMatchObject({
			boot: -1,
		});
		expect(argsOf({ ...filter, time: { from: 5, to: 9 } }, NOW)).toMatchObject({
			since: 5,
			until: 9,
		});
	});

	it("a search over 7 days can still be gone on with a quarter of an hour later", () => {
		const search = argsOf({ ...filter, time: "7d", search: "x" }, NOW);
		expect(journalWindowProblem(search, NOW / 1000 + 900)).toBeNull();
	});

	it("follows only a time that goes on until now", () => {
		expect(goesOn(filter)).toBe(true);
		expect(goesOn({ ...filter, time: "boot" })).toBe(true);
		expect(goesOn({ ...filter, time: "previous" })).toBe(false);
		expect(goesOn({ ...filter, time: { from: 1, to: 2 } })).toBe(false);
	});
});

describe("the lines on the page", () => {
	it("go on below from the last reading, also from one that found nothing", () => {
		const first = firstView(args, page(0, { more: true, older: "a" }));
		const next = withOlder(first, page(0, { more: true, older: "b" }));
		expect(next.chunks.at(-1)?.older).toBe("b");
		expect(next.more).toBe(true);
		// looking back does not move where new lines begin
		expect(withOlder(first, page(1, { newer: "other" })).newer).toBe("newer");
	});

	it("move on above over lines that were left out", () => {
		const view = withNewer(
			firstView(args, page(3)),
			page(0, { newer: "later", own: 2 }),
		);
		expect(view.newer).toBe("later");
		expect(view.own).toBe(2);
		expect(view.chunks).toHaveLength(1);
	});

	it("are never too many: the oldest readings go, and older ones can be asked for again", () => {
		let view = firstView(args, page(200, { older: "first" }));
		for (let i = 0; i < 6; i++)
			view = withNewer(view, page(400, { older: `live-${i}` }));
		const count = view.chunks.reduce((n, c) => n + c.entries.length, 0);
		expect(count).toBeLessThanOrEqual(LINES_MAX);
		expect(view.dropped).toBe(true);
		expect(view.more).toBe(true);
		expect(view.chunks.at(-1)?.older).toBe("live-1");
	});
});
