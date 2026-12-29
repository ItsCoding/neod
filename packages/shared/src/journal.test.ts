import { describe, expect, test } from "vitest";
import {
	JOURNAL_SOURCE_IDS,
	JOURNAL_SOURCES,
	JournalCursor,
	JournalReadArgs,
	journalSourcesOf,
	journalWindowProblem,
} from "./journal.js";

const ZERO = "0".repeat(32);
const CURSOR = `s=${ZERO};i=1a;b=${ZERO};m=ff;t=663bf1c076201;x=ffd81cd3fab2db07`;
const base = { source: "neo-all", priority: 4, limit: 200 } as const;
const NOW = 1_800_000_000;

describe("the sources of the log", () => {
	test("name units or one field that journald sets itself, and nothing that reads as an option", () => {
		for (const id of JOURNAL_SOURCE_IDS) {
			const { units, match } = JOURNAL_SOURCES[id];
			for (const unit of units ?? [])
				expect(unit).toMatch(/^[a-z][a-z0-9@.*-]+$/);
			if (match) expect(match).toMatch(/^_[A-Z_]+=[a-z]+$/);
		}
	});

	test("have a unit without a pattern: patterns alone that match nothing are an error for journalctl", () => {
		for (const id of JOURNAL_SOURCE_IDS) {
			const units = JOURNAL_SOURCES[id].units;
			if (units) expect(units.some((unit) => !unit.includes("*"))).toBe(true);
		}
	});

	test("a box shows only those it has", () => {
		expect(journalSourcesOf("panel")).toEqual(JOURNAL_SOURCE_IDS);
		expect(journalSourcesOf("worker")).toEqual([
			"neo-all",
			"helper",
			"tailscaled",
			"updates",
			"docker",
			"vms",
			"ssh",
			"kernel",
			"all",
		]);
	});
});

describe("what may be asked", () => {
	test("a source, a level and numbers; a cursor only in journald's own shape", () => {
		expect(JournalReadArgs.safeParse(base).success).toBe(true);
		expect(JournalCursor.safeParse(CURSOR).success).toBe(true);
		for (const wrong of [
			"",
			"--file=/etc/shadow",
			`${CURSOR} --all`,
			`${CURSOR}\n`,
			CURSOR.toUpperCase(),
			CURSOR.slice(2),
			CURSOR.replace("i=1a", "i=1a;i=1a"),
		])
			expect(JournalCursor.safeParse(wrong).success, wrong).toBe(false);
	});

	test.each([
		["an unknown source", { source: "neo.service" }],
		["a unit", { unit: "ssh.service" }],
		["a level between", { priority: 5 }],
		["a start of the host to come", { boot: 1 }],
		["a start too long ago", { boot: -10 }],
		["a time with a fraction", { since: 1.5 }],
		["a time as text", { since: "yesterday" }],
		["an empty search", { grep: "" }],
		["a long search", { grep: "x".repeat(101) }],
		["a search with a line break", { grep: "a\nb" }],
		["a search with an end of text", { grep: "a\0b" }],
		["no lines", { limit: 0 }],
		["too many lines", { limit: 501 }],
		["both directions", { beforeCursor: CURSOR, afterCursor: CURSOR }],
		["an end before the beginning", { since: 20, until: 10 }],
	])("refuses %s", (_name, change) => {
		expect(JournalReadArgs.safeParse({ ...base, ...change }).success).toBe(
			false,
		);
	});

	test("a search needs seven days at most, or one start of the host", () => {
		const day = 86_400;
		const problem = (args: Parameters<typeof journalWindowProblem>[0]) =>
			journalWindowProblem(args, NOW);
		expect(problem({ grep: "x" })).toMatch(/7 days/);
		expect(problem({ grep: "x", since: NOW - 8 * day })).toMatch(/7 days/);
		expect(problem({ grep: "x", since: NOW - 7 * day })).toBeNull();
		expect(
			problem({ grep: "x", since: NOW - 30 * day, until: NOW - 25 * day }),
		).toBeNull();
		// an end in the future does not make the time longer than it is
		expect(
			problem({ grep: "x", since: NOW - day, until: NOW + 90 * day }),
		).toBeNull();
		expect(problem({ grep: "x", boot: -1 })).toBeNull();
		expect(problem({ since: NOW - 300 * day })).toBeNull();
		expect(problem({ since: NOW - 401 * day })).toMatch(/far back/);
	});
});
