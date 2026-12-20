import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	CapSchedule,
	capDrops,
	chunked,
	isBusy,
	keepSince,
	RANGES,
	TIERS,
	TierRoller,
	writeWithoutWaiting,
} from "./tiers.js";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

/** A roller whose accumulator counts the rounds and sums a value; `written` collects what was handed over. */
function rig() {
	const roller = new TierRoller<{ n: number; sum: number }>();
	const written: { tier: string; at: number; n: number; sum: number }[] = [];
	const round = (at: number, value: number) =>
		roller.roll(
			at,
			(acc) => {
				const a = acc.get("s") ?? { n: 0, sum: 0 };
				a.n += 1;
				a.sum += value;
				acc.set("s", a);
			},
			(tier, acc) => {
				const a = acc.get("s");
				if (a) written.push({ tier, at, n: a.n, sum: a.sum });
			},
		);
	return { roller, written, round };
}

describe("tiers", () => {
	test("the three tiers keep a day, a week and thirty days", () => {
		expect(TIERS.m1).toEqual({ stepMs: MIN, keepMs: 24 * 60 * MIN });
		expect(TIERS.m5.keepMs).toBe(7 * 24 * 60 * MIN);
		expect(TIERS.m30.keepMs).toBe(30 * 24 * 60 * MIN);
	});

	test("each range is answered by the finest tier that reaches it", () => {
		expect(RANGES["24h"].tier).toBe("m1");
		expect(RANGES["7d"].tier).toBe("m5");
		expect(RANGES["30d"].tier).toBe("m30");
		for (const { tier, spanMs } of Object.values(RANGES))
			expect(spanMs).toBeLessThanOrEqual(TIERS[tier].keepMs);
	});

	test("keepSince is the oldest time that stays in a tier", () => {
		expect(keepSince("m1", T0)).toBe(T0 - 24 * 60 * MIN);
	});
});

describe("TierRoller", () => {
	test("adds to every tier and emits when the step has passed", () => {
		const { written, round } = rig();
		round(T0, 10);
		expect(written).toEqual([]);
		round(T0 + 30_000, 20);
		expect(written).toEqual([]);
		round(T0 + MIN, 30);
		// the m1 step (one minute) has passed: the mean of 10, 20, 30 is handed over
		expect(written).toEqual([{ tier: "m1", at: T0 + MIN, n: 3, sum: 60 }]);
	});

	test("m5 and m30 hold the rounds of their own step, not the m1 rows", () => {
		const { written, round } = rig();
		for (let i = 0; i <= 30; i += 1) round(T0 + i * MIN, 1);
		const m5 = written.filter((w) => w.tier === "m5");
		expect(m5.map((w) => w.n)).toEqual([6, 5, 5, 5, 5, 5]);
		expect(written.filter((w) => w.tier === "m30")).toEqual([
			{ tier: "m30", at: T0 + 30 * MIN, n: 31, sum: 31 },
		]);
	});

	test("the first round of a tier only sets its start", () => {
		const { written, round } = rig();
		round(T0, 5);
		expect(written).toEqual([]);
	});

	test("restore sets lastAt per tier, so a restart does not write at once", () => {
		const { roller, written, round } = rig();
		roller.restore([
			{ tier: "m1", last: T0 },
			{ tier: "m5", last: T0 },
			{ tier: "m30", last: T0 },
			{ tier: "m99", last: T0 },
			{ tier: "m1", last: null },
		]);
		round(T0 + 10_000, 1);
		expect(written).toEqual([]);
		round(T0 + MIN, 1);
		expect(written.map((w) => w.tier)).toEqual(["m1"]);
	});

	test("a clock behind the newest row emits nothing and keeps the accumulators out of it", () => {
		const { roller, written, round } = rig();
		roller.restore([{ tier: "m1", last: T0 + 10 * MIN }]);
		round(T0, 1);
		round(T0 + 5 * MIN, 1);
		expect(written.filter((w) => w.tier === "m1")).toEqual([]);
		// the other tiers (no rows yet) are not affected by the clock rule of m1
		round(T0 + 10 * MIN + MIN, 1);
		expect(written.filter((w) => w.tier === "m1")).toHaveLength(1);
		// and what was added while the clock was behind is not in the mean
		expect(written.find((w) => w.tier === "m1")?.n).toBe(1);
	});
});

describe("capDrops", () => {
	test("is empty at or under the cap", () => {
		expect(capDrops([{ tier: "m1", n: 5 }], 5)).toEqual([]);
		expect(capDrops([], 0)).toEqual([]);
	});

	test("gives each tier its proportional share of the excess", () => {
		const drops = capDrops(
			[
				{ tier: "m1", n: 600 },
				{ tier: "m5", n: 300 },
				{ tier: "m30", n: 100 },
			],
			800,
		);
		// 1000 rows, 200 over: 120, 60, 20
		expect(drops).toEqual([
			{ tier: "m1", drop: 120 },
			{ tier: "m5", drop: 60 },
			{ tier: "m30", drop: 20 },
		]);
	});

	test("never empties a tier", () => {
		const drops = capDrops(
			[
				{ tier: "m1", n: 1000 },
				{ tier: "m30", n: 2 },
			],
			10,
		);
		expect(drops.find((d) => d.tier === "m30")?.drop).toBeLessThanOrEqual(1);
		expect(capDrops([{ tier: "m1", n: 1 }], 0)).toEqual([]);
	});
});

describe("CapSchedule", () => {
	test("is due at the first look and then every ten minutes", () => {
		const s = new CapSchedule();
		expect(s.due(T0)).toBe(true);
		expect(s.due(T0 + 9 * MIN)).toBe(false);
		expect(s.due(T0 + 10 * MIN)).toBe(true);
		expect(s.due(T0 + 10 * MIN + 1)).toBe(false);
	});
});

describe("chunked", () => {
	test("slices a list", () => {
		expect([...chunked([1, 2, 3, 4, 5], 2)]).toEqual([[1, 2], [3, 4], [5]]);
		expect([...chunked([], 2)]).toEqual([]);
	});
});

describe("writeWithoutWaiting", () => {
	const db = () => {
		const d = openDb(":memory:");
		runMigrations(d);
		return d;
	};

	test("sets busy_timeout to 0 for the change and puts it back", () => {
		const d = db();
		d.$client.pragma("busy_timeout = 1234");
		let during: unknown;
		writeWithoutWaiting(
			d,
			() => {
				during = d.$client.pragma("busy_timeout", { simple: true });
			},
			{ onBusy: () => {}, onError: () => {} },
		);
		expect(during).toBe(0);
		expect(d.$client.pragma("busy_timeout", { simple: true })).toBe(1234);
	});

	test("counts a busy error and reports any other, and puts the timeout back both times", () => {
		const d = db();
		d.$client.pragma("busy_timeout = 777");
		const seen = { busy: 0, errors: [] as unknown[] };
		const hooks = {
			onBusy: () => seen.busy++,
			onError: (e: unknown) => seen.errors.push(e),
		};
		writeWithoutWaiting(
			d,
			() => {
				throw Object.assign(new Error("locked"), { code: "SQLITE_BUSY" });
			},
			hooks,
		);
		const other = new Error("disk full");
		writeWithoutWaiting(
			d,
			() => {
				throw other;
			},
			hooks,
		);
		expect(seen.busy).toBe(1);
		expect(seen.errors).toEqual([other]);
		expect(d.$client.pragma("busy_timeout", { simple: true })).toBe(777);
	});

	test("isBusy knows the busy family of codes", () => {
		expect(isBusy({ code: "SQLITE_BUSY" })).toBe(true);
		expect(isBusy({ code: "SQLITE_BUSY_SNAPSHOT" })).toBe(true);
		expect(isBusy({ code: "SQLITE_FULL" })).toBe(false);
		expect(isBusy(null)).toBe(false);
	});
});
