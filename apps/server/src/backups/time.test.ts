import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	hostZone,
	lastPlanned,
	nextPlanned,
	zonedParts,
	zonedToUtc,
} from "./time.js";

const Z = "Europe/Berlin";

describe("the host's zone", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// a zone set by hand that times cannot be computed in: the schedulers go on, in UTC
	test.each(["Etc/Unknown", ""])("%j counts as UTC", (timeZone) => {
		const resolved = new Intl.DateTimeFormat().resolvedOptions();
		vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
			...resolved,
			timeZone,
		});
		expect(hostZone()).toBe("UTC");
	});
});

test("no other server code reads the system's zone: one Node cannot compute with must not reach Intl", () => {
	const src = fileURLToPath(new URL("..", import.meta.url));
	const raw = readdirSync(src, { recursive: true, encoding: "utf8" })
		.filter(
			(file) =>
				file.endsWith(".ts") &&
				!file.endsWith(".test.ts") &&
				// the one place; and the Claude Code mod, which runs on the computer Claude runs on
				file !== join("backups", "time.ts") &&
				!file.startsWith("claude-view"),
		)
		.filter((file) =>
			/resolvedOptions\(\)\s*\.timeZone/.test(
				readFileSync(join(src, file), "utf8"),
			),
		);
	expect(raw).toEqual([]);
});

describe("wall clock in the host zone", () => {
	test("converts both ways on a normal day", () => {
		const t = zonedToUtc(2026, 11, 5, 3, 30, Z);
		expect(new Date(t).toISOString()).toBe("2026-11-05T02:30:00.000Z");
		expect(zonedParts(t, Z)).toMatchObject({
			y: 2026,
			mo: 11,
			d: 5,
			h: 3,
			mi: 30,
		});
	});

	test("lastPlanned and nextPlanned for a daily time", () => {
		const now = Date.UTC(2026, 10, 5, 12, 0);
		expect(
			new Date(lastPlanned(now, "03:30", [], Z) as number).toISOString(),
		).toBe("2026-11-05T02:30:00.000Z");
		expect(
			new Date(nextPlanned(now, "03:30", [], Z) as number).toISOString(),
		).toBe("2026-11-06T02:30:00.000Z");
		// Before the time of the day, the last one was yesterday.
		const early = Date.UTC(2026, 10, 5, 1, 0);
		expect(
			new Date(lastPlanned(early, "03:30", [], Z) as number).toISOString(),
		).toBe("2026-11-04T02:30:00.000Z");
	});

	test("days of the week restrict the plan", () => {
		// 5 Nov 2026 is a Thursday.
		const now = Date.UTC(2026, 10, 5, 12, 0);
		expect(
			new Date(lastPlanned(now, "03:30", ["mon"], Z) as number).toISOString(),
		).toBe("2026-11-02T02:30:00.000Z");
		expect(
			new Date(
				nextPlanned(now, "03:30", ["mon", "fri"], Z) as number,
			).toISOString(),
		).toBe("2026-11-06T02:30:00.000Z");
	});

	test("a time inside the skipped spring hour happens once, an hour later on the clock", () => {
		// Berlin 29 Mar 2026: 02:00 becomes 03:00, 02:30 does not exist.
		const t = zonedToUtc(2026, 3, 29, 2, 30, Z);
		expect(zonedParts(t, Z)).toMatchObject({ d: 29, h: 3, mi: 30 });
		const before = Date.UTC(2026, 2, 29, 0, 0);
		const after = Date.UTC(2026, 2, 29, 12, 0);
		// Not yet on the 29th at 00:00 UTC (01:00 local before the change): the last plan was the 28th; at noon it is the 29th.
		expect(zonedParts(lastPlanned(before, "02:30", [], Z) as number, Z).d).toBe(
			28,
		);
		expect(zonedParts(lastPlanned(after, "02:30", [], Z) as number, Z).d).toBe(
			29,
		);
		// And exactly one planned time falls on that day.
		const next = nextPlanned(before, "02:30", [], Z) as number;
		expect(zonedParts(next, Z).d).toBe(29);
		expect(zonedParts(nextPlanned(next, "02:30", [], Z) as number, Z).d).toBe(
			30,
		);
	});

	test("a time inside the repeated autumn hour happens once", () => {
		// Berlin 25 Oct 2026: 03:00 becomes 02:00, 02:30 happens twice.
		const t = zonedToUtc(2026, 10, 25, 2, 30, Z);
		const next = nextPlanned(t, "02:30", [], Z) as number;
		expect(zonedParts(next, Z)).toMatchObject({ d: 26, h: 2, mi: 30 });
		const day = Date.UTC(2026, 9, 25, 0, 0);
		let hits = 0;
		for (
			let cursor = nextPlanned(day, "02:30", [], Z) as number;
			zonedParts(cursor, Z).d === 25;
			cursor = nextPlanned(cursor, "02:30", [], Z) as number
		)
			hits += 1;
		expect(hits).toBe(1);
	});

	test("03:30 on the days of the change runs once", () => {
		for (const [y, m, d] of [
			[2026, 3, 29],
			[2026, 10, 25],
		] as const) {
			const start = Date.UTC(y, m - 1, d - 1, 12, 0);
			const first = nextPlanned(start, "03:30", [], Z) as number;
			const second = nextPlanned(first, "03:30", [], Z) as number;
			expect(zonedParts(first, Z)).toMatchObject({ d, h: 3, mi: 30 });
			expect(zonedParts(second, Z)).toMatchObject({ d: d + 1, h: 3, mi: 30 });
		}
	});
});
