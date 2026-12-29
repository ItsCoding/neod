import {
	JournalBoots,
	JournalPage,
	JournalReadArgs,
	type JournalReadArgs as ReadArgs,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createMockJournal } from "./journal.js";

const START = 1_800_000_000_000;

function rig() {
	let now = START;
	const journal = createMockJournal(() => now);
	const read = (args: Partial<ReadArgs> = {}) =>
		JournalPage.parse(
			journal.read(
				JournalReadArgs.parse({
					source: "all",
					priority: 7,
					limit: 50,
					...args,
				}),
			),
		);
	return { journal, read, wait: (ms: number) => (now += ms) };
}

describe("the log of the mock host", () => {
	test("pages back without a gap or a double, to its end", () => {
		const { read } = rig();
		const seen: number[] = [];
		let before: string | undefined;
		for (;;) {
			const page = read({ limit: 500, beforeCursor: before });
			seen.push(...page.entries.map((entry) => entry.at));
			if (!page.more) break;
			before = page.older ?? undefined;
		}
		expect(seen.length).toBeGreaterThan(8000);
		expect(seen.every((at, i) => i === 0 || (seen[i - 1] ?? 0) > at)).toBe(
			true,
		);
		expect(new Set(seen).size).toBe(seen.length);
	});

	test("goes on while it is followed", () => {
		const { read, wait } = rig();
		const newer = read().newer as string;
		expect(read({ afterCursor: newer })).toMatchObject({
			entries: [],
			newer,
		});
		wait(60_000);
		expect(read({ afterCursor: newer }).entries).toHaveLength(3);
	});

	test("knows the level, the source, the start and a search", () => {
		const { read, journal } = rig();
		expect(read({ priority: 3 }).entries.every((e) => e.priority === 3)).toBe(
			true,
		);
		expect(
			read({ source: "kernel" }).entries.every((e) => e.unit === null),
		).toBe(true);
		const [current, previous] = JournalBoots.parse(journal.boots()).boots;
		expect(read({ boot: -1 }).entries[0]?.boot).toBe(previous?.id);
		expect(read({ boot: 0 }).entries.at(-1)?.boot).toBe(current?.id);
		expect(
			read({ boot: 0, grep: "CERTIFICATE" }).entries.every((e) =>
				e.message.includes("certificate"),
			),
		).toBe(true);
		const nothing = read({ boot: 0, grep: "nowhere to be found" });
		expect(nothing).toMatchObject({ entries: [], more: true, stopped: "rows" });
		expect(
			read({
				boot: 0,
				grep: "nowhere to be found",
				beforeCursor: nothing.older as string,
			}).lookedTo,
		).toBeLessThan(nothing.lookedTo as number);
		expect(() => read({ grep: "x" })).toThrow(/7 days/);
		expect(() => read({ boot: -2 })).toThrow(/reach back/);
		expect(read().entries.some((entry) => entry.hidden > 0)).toBe(true);
	});
});
