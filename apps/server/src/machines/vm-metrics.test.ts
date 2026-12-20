import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainStats } from "@neo/host";
import { describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { pointBetween, VmMetricsService } from "./vm-metrics.js";

const T0 = 1_800_000_000_000;
const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";

function stat(over: Partial<DomainStats> = {}): DomainStats {
	return {
		name: "dev",
		uuid: UUID,
		state: 1,
		at: T0,
		cpuTimeNs: 0,
		vcpus: 2,
		balloonCurrentKiB: 2_097_152,
		balloonAvailableKiB: 2_000_000,
		balloonUnusedKiB: 500_000,
		blockRdBytes: 0,
		blockWrBytes: 0,
		netRxBytes: 0,
		netTxBytes: 0,
		...over,
	};
}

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
			const index = pending.findIndex((e) => e.id === handle);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	return { timers, pending };
}

/** A metrics service over scripted samples; `tick` fires the armed timer and lets the sample settle. */
function harness(
	script: () => DomainStats[],
	opts: { db?: Db; start?: number } = {},
) {
	let now = opts.start ?? T0;
	const { timers, pending } = manualTimers();
	const errors: unknown[] = [];
	const service = new VmMetricsService({
		driver: { stats: async () => script() },
		clock: () => now,
		timers,
		db: opts.db,
		onError: (e) => errors.push(e),
	});
	async function tick(afterMs: number): Promise<void> {
		now += afterMs;
		pending.shift()?.callback();
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return { service, pending, errors, tick, at: () => now };
}

const freshDb = (): Db => {
	const db = openDb(":memory:");
	runMigrations(db);
	return db;
};
const rowCount = (db: Db, where = "1 = 1"): number =>
	db.$client
		.prepare(`select count(*) from vm_metric_sample where ${where}`)
		.pluck()
		.get() as number;

describe("pointBetween", () => {
	test("cpu % from two samples of a 2-vCPU domain", () => {
		// 3 CPU-seconds in 10 s on 2 vCPUs: 15 %
		const point = pointBetween(
			stat({ at: T0, cpuTimeNs: 1e9 }),
			stat({ at: T0 + 10_000, cpuTimeNs: 4e9 }),
		);
		expect(point?.cpuPercent).toBeCloseTo(15, 5);
	});

	test("a counter reset gives 0, not negative", () => {
		const point = pointBetween(
			stat({ at: T0, cpuTimeNs: 9e9, blockRdBytes: 500, netRxBytes: 700 }),
			stat({
				at: T0 + 10_000,
				cpuTimeNs: 1e9,
				blockRdBytes: 10,
				netRxBytes: 20,
			}),
		);
		expect(point).toMatchObject({
			cpuPercent: 0,
			diskReadBps: 0,
			netRxBps: 0,
		});
	});

	test("rates are bytes per second between the two samples", () => {
		const point = pointBetween(
			stat({ at: T0 }),
			stat({
				at: T0 + 5_000,
				blockRdBytes: 5000,
				blockWrBytes: 1000,
				netRxBytes: 20_000,
				netTxBytes: 500,
			}),
		);
		expect(point).toMatchObject({
			diskReadBps: 1000,
			diskWriteBps: 200,
			netRxBps: 4000,
			netTxBps: 100,
		});
	});

	test("memory used is available minus unused, null when the guest does not report", () => {
		expect(
			pointBetween(stat(), stat({ at: T0 + 1000 }))?.memoryUsedMiB,
		).toBeCloseTo(1_500_000 / 1024, 5);
		expect(
			pointBetween(stat(), stat({ at: T0 + 1000, balloonAvailableKiB: null }))
				?.memoryUsedMiB,
		).toBeNull();
	});

	test("cpu never goes above 100 and no time passing gives no point", () => {
		expect(
			pointBetween(stat(), stat({ at: T0 + 1000, cpuTimeNs: 99e9 }))
				?.cpuPercent,
		).toBe(100);
		expect(pointBetween(stat(), stat())).toBeNull();
	});
});

describe("VmMetricsService", () => {
	test("cadence is 30 s without a subscriber and 5 s with one", async () => {
		const h = harness(() => []);
		h.service.start();
		expect(h.pending.map((p) => p.ms)).toEqual([0]);
		await h.tick(0);
		expect(h.pending.map((p) => p.ms)).toEqual([30_000]);
		const unsubscribe = h.service.subscribe(UUID, () => {});
		// the pending 30 s tick is replaced by a 5 s one
		expect(h.pending.map((p) => p.ms)).toEqual([5_000]);
		await h.tick(5_000);
		expect(h.pending.map((p) => p.ms)).toEqual([5_000]);
		unsubscribe();
		await h.tick(5_000);
		expect(h.pending.map((p) => p.ms)).toEqual([30_000]);
		expect(h.service.subscriberCount).toBe(0);
	});

	test("the first sample has no point, the second gives one to the subscriber", async () => {
		let n = 0;
		const h = harness(() => [
			stat({ at: T0 + n * 5000, cpuTimeNs: n * 2e9, uuid: UUID }),
		]);
		const got: number[] = [];
		h.service.subscribe(UUID, (p) => got.push(p.cpuPercent ?? -1));
		h.service.start();
		await h.tick(0);
		expect(h.service.latest(UUID)).toBeNull();
		n = 1;
		await h.tick(5_000);
		expect(h.service.latest(UUID)?.cpuPercent).toBeCloseTo(20, 5);
		expect(got).toHaveLength(1);
		expect(h.service.history(UUID, "1h")).toHaveLength(1);
	});

	test("stopped machines have null cpu: their numbers disappear and the history stays", async () => {
		let list: DomainStats[] = [];
		const h = harness(() => list);
		h.service.start();
		list = [stat({ at: T0, cpuTimeNs: 0 })];
		await h.tick(0);
		list = [stat({ at: T0 + 30_000, cpuTimeNs: 6e9 })];
		await h.tick(30_000);
		expect(h.service.latest(UUID)?.cpuPercent).toBeCloseTo(10, 5);
		const changes: string[][] = [];
		h.service.onSample((u) => changes.push(u));
		// libvirt still lists it, as shut off (stale counters)
		list = [stat({ at: T0 + 60_000, state: 5, cpuTimeNs: 240_000_000 })];
		await h.tick(30_000);
		expect(h.service.latest(UUID)).toBeNull();
		expect(h.service.history(UUID, "1h")).toHaveLength(1);
		expect(changes).toEqual([[UUID]]);
		// and a start begins again with a first sample that has no point
		list = [stat({ at: T0 + 90_000, cpuTimeNs: 0 })];
		await h.tick(30_000);
		expect(h.service.latest(UUID)).toBeNull();
	});

	test("tiers keep one point per step: 10 s, 1 min and 5 min", async () => {
		let n = 0;
		const h = harness(() => [stat({ at: T0 + n * 5000, cpuTimeNs: n * 1e9 })]);
		h.service.start();
		// 5 s samples for 12 minutes
		for (n = 0; n <= 144; n++) await h.tick(n === 0 ? 0 : 5_000);
		const fine = h.service.history(UUID, "1h");
		const medium = h.service.history(UUID, "24h");
		const coarse = h.service.history(UUID, "7d");
		expect(fine.length).toBeGreaterThan(medium.length);
		expect(medium.length).toBeGreaterThan(coarse.length);
		expect(fine[1] && fine[0] ? fine[1].at - fine[0].at : 0).toBe(10_000);
		expect(medium[1] && medium[0] ? medium[1].at - medium[0].at : 0).toBe(
			60_000,
		);
		expect(coarse[1] && coarse[0] ? coarse[1].at - coarse[0].at : 0).toBe(
			300_000,
		);
	});

	test("a failing sample is reported and sampling goes on", async () => {
		let fail = true;
		const h = harness(() => {
			if (fail) throw new Error("virsh is down");
			return [];
		});
		h.service.start();
		await h.tick(0);
		expect(h.errors).toHaveLength(1);
		expect(h.pending.map((p) => p.ms)).toEqual([30_000]);
		fail = false;
		await h.tick(30_000);
		expect(h.errors).toHaveLength(1);
	});

	test("an unknown machine has no history; stop cancels the timer", async () => {
		const h = harness(() => []);
		expect(h.service.history("nope", "7d")).toEqual([]);
		h.service.start();
		h.service.stop();
		expect(h.pending).toEqual([]);
	});
});

describe("VmMetricsService persistence", () => {
	const B = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a62";
	const MIN = 60_000;
	const HOUR = 60 * MIN;
	const DAY = 24 * HOUR;

	/** A service over `db` whose machines `uuids` run and burn 1 CPU-second per sample; `gone` removes one. */
	function rig(
		db: Db,
		uuids: string[],
		opts: { start?: number; vcpus?: number } = {},
	) {
		let n = 0;
		let list = uuids;
		const h: ReturnType<typeof harness> = harness(
			() =>
				list.map((uuid) =>
					stat({
						uuid,
						at: h.at(),
						cpuTimeNs: n * 1e9,
						vcpus: opts.vcpus ?? 1,
					}),
				),
			{ db, start: opts.start },
		);
		h.service.start();
		return {
			h,
			/** One sampling round `afterMs` later. */
			async round(afterMs: number) {
				n += 1;
				await h.tick(afterMs);
			},
			only(next: string[]) {
				list = next;
			},
		};
	}

	test("history survives a new service on the same db", async () => {
		const db = freshDb();
		const first = rig(db, [UUID]);
		await first.round(0);
		for (let i = 0; i < 20; i++) await first.round(30_000);
		const before = first.h.service.history(UUID, "1h");
		expect(before.length).toBeGreaterThan(10);
		first.h.service.stop();

		const second = harness(() => [], { db, start: first.h.at() });
		expect(second.service.history(UUID, "1h")).toEqual(before);
		expect(second.service.history(UUID, "24h")).toEqual(
			first.h.service.history(UUID, "24h"),
		);
		expect(second.service.history(UUID, "7d")).toEqual(
			first.h.service.history(UUID, "7d"),
		);
		// the restored machine is not running as far as this service knows: no current numbers
		expect(second.service.latest(UUID)).toBeNull();
	});

	test("restoring fills at most the ring size per tier, the newest points, oldest first", () => {
		const db = freshDb();
		const now = T0 + HOUR;
		const insert = db.$client.prepare(
			"insert into vm_metric_sample (uuid, tier, ts, point) values (?, 'fine', ?, ?)",
		);
		// 400 points one second apart inside the last hour: the fine ring holds 360
		for (let i = 0; i < 400; i++) {
			const at = now - 400_000 + i * 1000;
			insert.run(UUID, at, JSON.stringify({ at, cpuPercent: i }));
		}
		const service = harness(() => [], { db, start: now }).service;
		const points = service.history(UUID, "1h");
		expect(points).toHaveLength(360);
		expect(points[0]?.cpuPercent).toBe(40);
		expect(points.at(-1)?.cpuPercent).toBe(399);
	});

	test("restoring drops what is older than its tier and deletes it", () => {
		const db = freshDb();
		const now = T0 + 10 * DAY;
		const insert = db.$client.prepare(
			"insert into vm_metric_sample (uuid, tier, ts, point) values (?, ?, ?, ?)",
		);
		const point = (at: number) => JSON.stringify({ at, cpuPercent: 1 });
		insert.run(UUID, "fine", now - 2 * HOUR, point(now - 2 * HOUR));
		insert.run(UUID, "fine", now - 10 * MIN, point(now - 10 * MIN));
		insert.run(UUID, "coarse", now - 8 * DAY, point(now - 8 * DAY));
		const service = harness(() => [], { db, start: now }).service;
		expect(service.history(UUID, "1h")).toHaveLength(1);
		expect(service.history(UUID, "7d")).toHaveLength(0);
		expect(rowCount(db)).toBe(1);
	});

	test("retention deletes old rows per tier", async () => {
		const db = freshDb();
		const r = rig(db, [UUID]);
		await r.round(0);
		// 3 hours of one sample a minute
		for (let i = 0; i < 180; i++) await r.round(MIN);
		const now = r.h.at();
		const oldest = (tier: string) =>
			db.$client
				.prepare("select min(ts) from vm_metric_sample where tier = ?")
				.pluck()
				.get(tier) as number;
		// the fine tier keeps an hour, the medium and coarse tiers keep everything so far
		expect(oldest("fine")).toBeGreaterThanOrEqual(now - HOUR);
		expect(oldest("medium")).toBeLessThan(now - 2 * HOUR);
		expect(oldest("coarse")).toBeLessThan(now - 2 * HOUR);
		expect(rowCount(db, "tier = 'fine'")).toBeLessThanOrEqual(361);
		// a day later the medium tier has dropped its first day too
		await r.round(DAY + HOUR);
		await r.round(MIN);
		expect(oldest("medium")).toBeGreaterThanOrEqual(r.h.at() - DAY);
	});

	test("one transaction per round, however many machines and tiers", async () => {
		const db = freshDb();
		const spy = vi.spyOn(db, "transaction");
		const r = rig(db, [UUID, B]);
		await r.round(0); // the first sample of a machine has no point: nothing to write
		expect(spy).not.toHaveBeenCalled();
		await r.round(30_000);
		expect(spy).toHaveBeenCalledTimes(1);
		// two machines x three tiers
		expect(rowCount(db)).toBe(6);
		await r.round(30_000);
		expect(spy).toHaveBeenCalledTimes(2);
	});

	test("a deleted machine's rows go after 7 days", async () => {
		const db = freshDb();
		const r = rig(db, [UUID, B]);
		await r.round(0);
		for (let i = 0; i < 10; i++) await r.round(30_000);
		expect(rowCount(db, `uuid = '${UUID}'`)).toBeGreaterThan(0);
		r.only([B]);
		// six days later its newest rows are still there (and so is its history in memory)
		await r.round(6 * DAY);
		await r.round(30_000);
		expect(rowCount(db, `uuid = '${UUID}'`)).toBeGreaterThan(0);
		expect(r.h.service.history(UUID, "7d").length).toBeGreaterThan(0);
		// past 7 days they are gone, in the table and in memory
		await r.round(2 * DAY);
		await r.round(30_000);
		expect(rowCount(db, `uuid = '${UUID}'`)).toBe(0);
		expect(r.h.service.history(UUID, "7d")).toEqual([]);
		expect(rowCount(db, `uuid = '${B}'`)).toBeGreaterThan(0);
	});

	test("forget removes a deleted machine at once", async () => {
		const db = freshDb();
		const r = rig(db, [UUID, B]);
		await r.round(0);
		await r.round(30_000);
		r.h.service.forget(UUID);
		expect(rowCount(db, `uuid = '${UUID}'`)).toBe(0);
		expect(rowCount(db, `uuid = '${B}'`)).toBeGreaterThan(0);
		expect(r.h.service.history(UUID, "1h")).toEqual([]);
		expect(r.h.service.latest(UUID)).toBeNull();
	});

	test("DST change does not reorder points: stored in UTC epoch ms, restored in the order they were taken", async () => {
		// Europe/Berlin leaves summer time at 2026-10-25T01:00:00Z (03:00 CEST becomes 02:00 CET): the local clock repeats
		// an hour. Points are epoch ms, so nothing repeats and nothing moves.
		const start = Date.UTC(2026, 9, 25, 0, 30);
		const db = freshDb();
		const r = rig(db, [UUID], { start });
		await r.round(0);
		for (let i = 0; i < 24; i++) await r.round(5 * MIN);
		const stored = db.$client
			.prepare(
				"select ts from vm_metric_sample where tier = 'medium' order by rowid",
			)
			.pluck()
			.all() as number[];
		expect(stored.length).toBeGreaterThan(10);
		expect(stored).toEqual([...stored].sort((a, b) => a - b));
		expect(stored.some((ts) => ts > Date.UTC(2026, 9, 25, 1, 0))).toBe(true);
		expect(stored.some((ts) => ts < Date.UTC(2026, 9, 25, 1, 0))).toBe(true);
		const restored = harness(() => [], { db, start: r.h.at() }).service;
		const times = restored.history(UUID, "24h").map((p) => p.at);
		expect(times).toEqual(stored);
	});

	test("a busy database skips the write, counts it and never blocks the sampler", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-vm-metrics-"));
		const file = join(dir, "neo.db");
		const db = openDb(file);
		runMigrations(db);
		const other = openDb(file);
		try {
			const r = rig(db, [UUID]);
			await r.round(0);
			// another connection holds the write lock
			other.$client.exec("BEGIN IMMEDIATE");
			const began = Date.now();
			await r.round(30_000);
			// busy_timeout is 5 s: waiting for it would be visible
			expect(Date.now() - began).toBeLessThan(1_500);
			expect(r.h.errors).toEqual([]);
			expect(r.h.service.skippedWrites).toBe(1);
			// the point is in memory all the same
			expect(r.h.service.history(UUID, "1h")).toHaveLength(1);
			expect(db.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
			other.$client.exec("COMMIT");
			// the skipped round left nothing behind; the next one writes its fine and medium points
			expect(rowCount(db)).toBe(0);
			await r.round(60_000);
			expect(r.h.service.skippedWrites).toBe(1);
			expect(rowCount(db)).toBe(2);
		} finally {
			db.$client.close();
			other.$client.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("another database error is reported and the sampler goes on", async () => {
		const db = freshDb();
		const r = rig(db, [UUID]);
		await r.round(0);
		db.$client.exec("drop table vm_metric_sample");
		await r.round(30_000);
		expect(r.h.errors).toHaveLength(1);
		expect(r.h.service.skippedWrites).toBe(0);
		expect(r.h.service.history(UUID, "1h")).toHaveLength(1);
	});

	test("without a database nothing changes", async () => {
		const h = harness(() => [stat({ at: T0, cpuTimeNs: 0 })]);
		h.service.start();
		await h.tick(0);
		expect(h.service.skippedWrites).toBe(0);
	});
});
