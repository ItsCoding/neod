import type { MetricsDriver } from "@neo/host";
import type { HostSample } from "@neo/shared";
import { asc, eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { metricSample } from "../db/schema.js";
import {
	type HistoryRange,
	type MetricsEvent,
	MetricsService,
	type Timers,
} from "./service.js";

const HOUR_MS = 3_600_000;
const RANGE_NAMES: HistoryRange[] = ["1h", "6h", "24h", "7d"];

function freshDb(): Db {
	const db = openDb(":memory:");
	runMigrations(db);
	return db;
}

function sampleAt(timestamp: number, cpuPercent = 23): HostSample {
	return {
		timestamp,
		cpuPercent,
		load1: 0,
		load5: 0,
		load15: 0,
		memory: { total: 1, used: 0, cache: 0 },
		disk: { total: 1, used: 0, readBps: 0, writeBps: 0 },
		network: [],
	};
}

// Timers the test fires by hand: the cadence is observable and nothing sleeps.
function manualTimers() {
	const pending: { id: number; ms: number; callback: () => void }[] = [];
	let nextId = 1;
	const timers: Timers = {
		setTimeout(callback, ms) {
			const id = nextId++;
			pending.push({ id, ms, callback });
			return id;
		},
		clearTimeout(handle) {
			const index = pending.findIndex((entry) => entry.id === handle);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	return { timers, pending };
}

function harness(driver?: MetricsDriver, db?: Db) {
	let now = 0;
	const { timers, pending } = manualTimers();
	const errors: unknown[] = [];
	const service = new MetricsService({
		driver: driver ?? {
			async sample() {
				return sampleAt(now);
			},
		},
		clock: () => now,
		timers,
		onError: (error) => errors.push(error),
		db,
	});
	// Advance the clock, run the armed sample, and let its promise settle.
	async function tick(afterMs: number): Promise<void> {
		now += afterMs;
		const next = pending.shift();
		next?.callback();
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return { service, pending, errors, tick };
}

describe("MetricsService", () => {
	test("resubscribing yields a snapshot first, then deltas", async () => {
		const h = harness();
		const first: MetricsEvent[] = [];
		const unsubscribe = h.service.subscribe((event) => first.push(event));
		expect(first).toEqual([{ kind: "snapshot", latest: null }]);
		await h.tick(0);
		expect(first[1]).toEqual({ kind: "delta", sample: sampleAt(0) });
		unsubscribe();

		const second: MetricsEvent[] = [];
		h.service.subscribe((event) => second.push(event));
		expect(second).toEqual([{ kind: "snapshot", latest: sampleAt(0) }]);
	});

	test("samples every 5 s with a subscriber and every 30 s without", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		expect(h.pending[0]?.ms).toBe(30_000);

		h.service.subscribe(() => {});
		expect(h.pending).toHaveLength(1);
		expect(h.pending[0]?.ms).toBe(5_000);
	});

	test("a failed sample is reported and sampling carries on", async () => {
		let calls = 0;
		const h = harness({
			async sample() {
				calls++;
				if (calls === 1) throw new Error("proc unreadable");
				return sampleAt(0);
			},
		});
		h.service.start();
		await h.tick(0);
		expect(h.errors).toHaveLength(1);
		expect(h.pending).toHaveLength(1);
	});

	test("stop cancels the pending sample", () => {
		const h = harness();
		h.service.start();
		h.service.stop();
		expect(h.pending).toHaveLength(0);
	});

	test("history keeps 10 s points for 1 h, 1 min for 24 h and 5 min for 7 d", async () => {
		const h = harness();
		h.service.subscribe(() => {});
		// Two hours of 5 s samples.
		for (let step = 0; step <= 2 * 720; step++) {
			await h.tick(step === 0 ? 0 : 5_000);
		}

		// 360 points spanning the last hour at 10 s steps: 3610 s .. 7200 s.
		const hour = h.service.history("1h");
		expect(hour).toHaveLength(360);
		expect(hour.at(0)?.timestamp).toBe(2 * HOUR_MS - HOUR_MS + 10_000);
		expect(hour.at(-1)?.timestamp).toBe(2 * HOUR_MS);

		expect(h.service.history("6h")).toHaveLength(121);
		expect(h.service.history("24h")).toHaveLength(121);
		expect(h.service.history("7d")).toHaveLength(25);
	});

	test("history survives a restart: a new service over the same database returns it", async () => {
		const db = freshDb();
		const before = harness(undefined, db);
		before.service.subscribe(() => {});
		// Two hours of 5 s samples, so the 1 h rows must also age out of the table.
		for (let step = 0; step <= 2 * 720; step++) {
			await before.tick(step === 0 ? 0 : 5_000);
		}

		const after = harness(undefined, db);
		for (const range of RANGE_NAMES) {
			const earlier = before.service.history(range);
			expect(earlier.length).toBeGreaterThan(0);
			expect(after.service.history(range)).toEqual(earlier);
		}
	});

	test("the database keeps each tier only within its span", async () => {
		const db = freshDb();
		const h = harness(undefined, db);
		h.service.subscribe(() => {});
		for (let step = 0; step <= 2 * 720; step++) {
			await h.tick(step === 0 ? 0 : 5_000);
		}

		const fine = db
			.select({ ts: metricSample.ts })
			.from(metricSample)
			.where(eq(metricSample.kind, "fine"))
			.orderBy(asc(metricSample.ts))
			.all();
		const newest = 2 * HOUR_MS;
		expect(fine.at(0)?.ts).toBeGreaterThanOrEqual(newest - HOUR_MS);
		expect(fine.length).toBeLessThanOrEqual(361);
		expect(fine.at(-1)?.ts).toBe(newest);
	});

	test("a backward wall-clock step keeps history sorted and sampling resumes", async () => {
		const db = freshDb();
		const h = harness(undefined, db);
		h.service.subscribe(() => {});
		await h.tick(0);
		for (let i = 0; i < 20; i++) await h.tick(5_000); // up to 100 s
		await h.tick(-60_000); // the clock steps back to 40 s
		for (let i = 0; i < 3; i++) await h.tick(5_000); // 45, 50, 55 s

		// The points after 40 s belonged to the old timeline and are gone.
		const hour = h.service.history("1h").map((point) => point.timestamp);
		expect(hour).toEqual([0, 10_000, 20_000, 30_000, 40_000, 50_000]);
		for (const range of RANGE_NAMES) {
			const times = h.service.history(range).map((point) => point.timestamp);
			expect(times).toEqual([...times].sort((a, b) => a - b));
		}
		const stored = db
			.select({ ts: metricSample.ts })
			.from(metricSample)
			.where(eq(metricSample.kind, "fine"))
			.orderBy(asc(metricSample.ts))
			.all()
			.map((row) => row.ts);
		expect(stored).toEqual(hour);
	});
});
