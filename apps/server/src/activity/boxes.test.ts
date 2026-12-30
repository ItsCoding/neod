import { createMockMetrics } from "@neo/host";
import {
	ACTIVITY_OPS,
	type ActivityLiveEvent,
	AGENT_OPS,
	type BoxActivityReading,
	type BoxId,
	type BoxView,
	NeoError,
	type Regional,
} from "@neo/shared";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import { startTestBox, type TestBox } from "../agent/test-rig.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { BOX_SILENCE_MS, BoxActivity } from "./boxes.js";

const BOX = "box-00000b02" as BoxId;
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
/** The owner's own panel reads the attention list. */
const HOME = { panel: true };

/** Timers a test fires by hand. */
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
	/** Runs what is due, and lets what it started finish. */
	const fire = async () => {
		for (const entry of pending.splice(0)) entry.callback();
		for (let i = 0; i < 20; i++)
			await new Promise((resolve) => setImmediate(resolve));
	};
	return { timers, pending, fire };
}

const view = (patch: Partial<BoxView> & Pick<BoxView, "id">): BoxView => ({
	name: patch.id === "local" ? "neo-host" : "second-box",
	color: "teal",
	address: "192.168.1.20",
	link: "online",
	since: T0,
	reason: null,
	release: "1.0.0-aaaaaaa",
	memoryBytes: null,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: 4,
	terminalEnabled: true,
	canWake: false,
	...patch,
});

/** A box's counters after `seconds` of its own time, at its wall clock `wall`. Every second: half a core and a unit's memory. */
function reading(
	seconds: number,
	wall: number,
	patch: Partial<BoxActivityReading> = {},
): BoxActivityReading {
	return {
		at: wall,
		monotonicMs: 1000 + seconds * 1000,
		uptimeSeconds: 100 + seconds,
		threads: 4,
		host: {
			timestamp: wall,
			cpuPercent: 40,
			load1: 1,
			load5: 1,
			load15: 1,
			memory: { total: 8000, used: 4000, cache: 100 },
			disk: { total: 100, used: 50, readBps: 1, writeBps: 2 },
			network: [{ iface: "eth0", rxBps: 3, txBps: 4 }],
		},
		scopes: {
			available: true,
			reason: null,
			at: wall,
			cpuCount: 4,
			memTotalBytes: 8000,
			scopes: [
				{
					path: "system.slice/nginx.service",
					cpuUsec: seconds * 500_000,
					memoryBytes: 1234,
					memoryLimitBytes: null,
					ioReadBytes: seconds * 100,
					ioWriteBytes: 0,
					pids: 3,
				},
			],
		},
		hardware: {
			at: wall,
			threads: [
				{
					id: 0,
					core: 0,
					busy: seconds * 25,
					total: seconds * 100,
					mhz: 3000,
					deepIdleUs: 0,
				},
			],
			temps: [
				{ chip: "k10temp", label: "Tctl", celsius: 55, highCelsius: null },
			],
			gpu: null,
			memory: {
				swapInPages: 0,
				swapOutPages: 0,
				majFaults: 0,
				oomKills: 0,
				dirtyBytes: 5,
			},
			disks: [],
			nfs: [],
			network: {
				tcpRetrans: 0,
				tcpInErrs: 0,
				established: 7,
				conntrack: null,
				conntrackMax: null,
				openFiles: 9,
			},
			sources: { cpu: { ok: true, reason: null } },
		},
		power: {
			domains: [
				{
					name: "package-0",
					energyUj: seconds * 10_000_000,
					rangeUj: 1e12,
				},
			],
		},
		powerIssue: null,
		dockerOff: false,
		containers: [],
		stats: [],
		vmOff: false,
		machines: [],
		domains: [],
		...patch,
	};
}

const facts = (mount = "/srv") => ({
	at: 1,
	cpuCount: 4,
	load: { one: 1, five: 1, fifteen: 1 },
	memory: { totalBytes: 8000, usedBytes: 4000 },
	swap: { totalBytes: 0, usedBytes: 0 },
	pressure: { cpu: null, memory: null, io: null },
	uptimeSeconds: 100,
	mounts: [{ mount, fstype: "ext4", totalBytes: 1000, usedBytes: 900 }],
	sensors: [],
	failedUnits: { known: true, units: [] },
});

function harness(
	o: { db?: ReturnType<typeof openDb>; regional?: () => Regional } = {},
) {
	const db = o.db ?? openDb(":memory:");
	if (!o.db) runMigrations(db);
	const state = {
		now: T0,
		box: view({ id: BOX }) as BoxView | null,
		/** What the box answers next: a reading, an error, or nothing at all. */
		answer: undefined as
			| ((facts: boolean) => BoxActivityReading | Error | "never")
			| undefined,
		asked: [] as boolean[],
		seconds: 0,
		/** How far the time of day was set, so far: no time passed by that. */
		set: 0,
	};
	const local = view({ id: "local" as BoxId, release: "1.0.0-aaaaaaa" });
	let changed = () => {};
	const boxes = {
		list: () => [local, ...(state.box ? [state.box] : [])],
		connection: () =>
			({
				async request(_op: string, args: { facts: boolean }) {
					state.asked.push(args.facts);
					const answer =
						state.answer?.(args.facts) ??
						reading(state.seconds, state.now, {
							...(args.facts ? { facts: facts() } : {}),
						});
					if (answer === "never") return await new Promise(() => {});
					if (answer instanceof Error) throw answer;
					return answer;
				},
			}) as never,
		onChange(callback: () => void) {
			changed = callback;
			return () => {};
		},
	};
	const { timers, pending, fire } = manualTimers();
	const errors: unknown[] = [];
	const activity = new BoxActivity({
		db,
		boxes,
		clock: () => state.now,
		monotonic: () => state.now - T0 - state.set,
		timers,
		onError: (error) => errors.push(error),
		...(o.regional ? { regional: o.regional } : {}),
	});
	/** Sets the panel's time of day, as a person or a time server does. */
	const setClock = (by: number) => {
		state.now += by;
		state.set += by;
	};
	/** Lets `seconds` pass on both computers and runs the box's next round. */
	const round = async (seconds = 30) => {
		state.now += seconds * 1000;
		state.seconds += seconds;
		await fire();
	};
	const link = (patch: Partial<BoxView> | null) => {
		state.box = patch === null ? null : view({ id: BOX, ...patch });
		changed();
	};
	const rows = (where = "1") =>
		db.$client
			.prepare(
				`select ts, tier, kind, key, cpu_pct as cpu, net_rx_bps as rx from activity_box_sample where ${where} order by ts, kind`,
			)
			.all() as {
			ts: number;
			tier: string;
			kind: string;
			key: string;
			cpu: number;
			rx: number;
		}[];
	const count = (table: string) =>
		db.$client.prepare(`select count(*) from ${table}`).pluck().get() as number;
	const times = () => [
		...new Set(rows("tier = 'm1'").map((r) => (r.ts - T0) / 1000)),
	];
	return {
		db,
		state,
		activity,
		errors,
		round,
		setClock,
		fire,
		pending,
		link,
		rows,
		count,
		times,
	};
}

describe("reading a second box", () => {
	test("the first reading has no rates and is not saved; the next are, in the box's tables only", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		expect(h.state.asked).toEqual([true]);
		for (let i = 0; i < 4; i++) await h.round();
		expect(h.errors).toEqual([]);
		const unit = h.rows("kind = 'unit' and tier = 'm1'");
		expect(unit.length).toBeGreaterThan(0);
		// half a core of four, by the box's own counters and clock
		for (const row of unit) expect(row.cpu).toBeCloseTo(12.5, 5);
		for (const row of h.rows("kind = 'host'")) {
			expect(row.cpu).toBe(40);
			expect(row.rx).toBe(3);
		}
		expect(h.count("activity_sample")).toBe(0);
		expect(h.count("activity_metric")).toBe(0);
		expect(h.count("activity_event")).toBe(0);
		expect(h.count("activity_box_metric")).toBeGreaterThan(0);
		const service = h.activity.for(BOX);
		expect(
			service.history({ kind: "unit", key: "nginx.service", range: "1h" }),
		).toHaveLength(unit.length);
		expect(
			service.hardwareSeries({ names: ["power.package.w"], range: "1h" })[0]
				?.points[0]?.value,
		).toBeCloseTo(10, 5);
		expect(service.snapshot()?.at).toBe(h.state.now);
		expect(service.listEvents({ limit: 5 })).toEqual([]);
		h.activity.stop();
	});

	test("the facts are asked for every 30 seconds, however fast a page watches", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		const stop = h.activity.for(BOX).subscribe(() => {});
		for (let i = 0; i < 7; i++) await h.round(5);
		expect(h.state.asked).toEqual([
			true,
			false,
			false,
			false,
			false,
			false,
			true,
			false,
		]);
		const system = await h.activity.for(BOX).system();
		expect(system.disks.map((d) => d.mount)).toEqual(["/srv"]);
		expect(system.at).toBeGreaterThanOrEqual(T0);
		stop();
		h.activity.stop();
	});

	test("a box whose clock is hours wrong, and then jumps, changes nothing", async () => {
		const h = harness();
		let wall = T0 - 5 * HOUR;
		h.state.answer = () => reading(h.state.seconds, wall);
		h.activity.start();
		await h.fire();
		const live: ActivityLiveEvent[] = [];
		const service = h.activity.for(BOX);
		for (let i = 0; i < 4; i++) {
			wall += i === 2 ? 3 * HOUR : 30_000;
			await h.round();
		}
		service.subscribe((e) => live.push(e))();
		for (const row of h.rows()) {
			expect(row.ts).toBeGreaterThan(T0);
			expect(row.ts).toBeLessThanOrEqual(h.state.now);
		}
		for (const row of h.rows("kind = 'unit'"))
			expect(row.cpu).toBeCloseTo(12.5, 5);
		let hardware: { at: number; power: { packageW: number | null } } | null =
			null;
		service.subscribeHardware((l) => {
			hardware = l;
		})();
		expect(hardware).toMatchObject({ at: h.state.now });
		expect(
			(hardware as { power: { packageW: number } } | null)?.power.packageW,
		).toBeCloseTo(10, 5);
		h.activity.stop();
	});

	test("at most one question is open; a box that never answers is asked no second time", async () => {
		const h = harness();
		h.state.answer = () => "never";
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 5; i++) await h.round();
		expect(h.state.asked).toHaveLength(1);
		expect(h.count("activity_box_sample")).toBe(0);
		h.activity.stop();
	});

	test("a box that went away is not asked; what is stored has a hole and no point of zero after it", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 4; i++) await h.round();
		const before = h.times();
		const asked = h.state.asked.length;
		h.link({ link: "offline", since: h.state.now });
		// what was added up since the last saved minute is written at its own time
		expect(before).toEqual([90]);
		expect(h.times()).toEqual([90, 120]);
		expect(h.activity.for(BOX).snapshot()).toBeNull();
		for (let i = 0; i < 20; i++) await h.round();
		expect(h.state.asked).toHaveLength(asked);
		h.link({ link: "online", since: h.state.now });
		for (let i = 0; i < 3; i++) await h.round();
		const times = h.times();
		const after = times.filter((t) => t > 120);
		expect(after[0]).toBeGreaterThanOrEqual(720);
		for (const row of h.rows("kind = 'unit'"))
			expect(row.cpu).toBeCloseTo(12.5, 5);
		h.activity.stop();
	});

	test("after a long silence with the connection up, the next reading is a first one", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 3; i++) await h.round();
		h.state.answer = () => new NeoError("UNAVAILABLE", "did not answer");
		for (let i = 0; i < 20; i++) await h.round();
		h.state.answer = undefined;
		await h.round();
		const last = Math.max(...h.times());
		expect(last).toBeLessThanOrEqual(90);
		await h.round();
		await h.round();
		expect(Math.max(...h.times())).toBeGreaterThan(600);
		h.activity.stop();
	});

	test("a box on another release is not asked, and says which side needs the update", async () => {
		const h = harness();
		h.state.box = view({
			id: BOX,
			link: "mismatch",
			release: "0.9.0-bbbbbbb",
			update: { step: "sending", message: "Sending the release" },
		});
		h.activity.start();
		await h.fire();
		await h.round();
		expect(h.state.asked).toEqual([]);
		expect(h.activity.state(BOX)).toEqual({
			state: "old",
			since: T0,
			lastAt: null,
			update: { step: "sending", message: "Sending the release" },
		});
		h.link({ link: "mismatch", release: "1.1.0-ccccccc" });
		expect(h.activity.state(BOX)).toMatchObject({ state: "old", newer: true });
		h.activity.stop();
	});

	test("a box that does not know the question is old, until it answers", async () => {
		const h = harness();
		h.state.answer = () => new NeoError("INVALID", "Unknown operation");
		h.activity.start();
		await h.fire();
		expect(h.activity.state(BOX).state).toBe("old");
		h.state.answer = undefined;
		await h.round();
		expect(h.activity.state(BOX).state).toBe("live");
		h.activity.stop();
	});

	test("an older helper on the box costs the power numbers only", async () => {
		const h = harness();
		h.state.answer = () =>
			reading(h.state.seconds, h.state.now, {
				power: null,
				powerIssue: "old",
			});
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 3; i++) await h.round();
		const service = h.activity.for(BOX);
		const { sources } = await service.hardwareFacts();
		expect(sources.power?.ok).toBe(false);
		expect(sources.power?.reason).toContain("Update neod");
		expect(sources.cpu?.ok).toBe(true);
		expect(h.rows("kind = 'unit'").length).toBeGreaterThan(0);
		h.activity.stop();
	});

	test("a box without Docker says so where this server says Docker is off", async () => {
		const h = harness();
		h.state.answer = () =>
			reading(h.state.seconds, h.state.now, {
				dockerOff: true,
				containers: null,
				stats: null,
				vmOff: true,
				machines: null,
				domains: null,
			});
		h.activity.start();
		await h.fire();
		const { sources } = h.activity.for(BOX).snapshot() ?? {};
		expect(sources?.docker).toEqual({
			ok: false,
			reason: "This computer has no Docker.",
		});
		expect(sources?.libvirt.reason).toBe(
			"This computer runs no virtual machines.",
		);
		h.activity.stop();
	});

	test("live, silent, away: the state says since when", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 3; i++) await h.round();
		expect(h.activity.state(BOX)).toEqual({
			state: "live",
			since: null,
			lastAt: h.state.now,
		});
		const heard = h.state.now;
		h.state.answer = () => new NeoError("UNAVAILABLE", "did not answer");
		h.state.now += BOX_SILENCE_MS + 1000;
		expect(h.activity.state(BOX)).toEqual({
			state: "away",
			since: heard,
			lastAt: heard,
		});
		h.link({ link: "offline", since: h.state.now });
		expect(h.activity.state(BOX)).toMatchObject({
			state: "away",
			since: heard,
		});
		h.activity.stop();
	});

	test("after a restart of this server the last saved reading says since when the box is away", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 3; i++) await h.round();
		h.activity.stop();
		const saved = Math.max(...h.rows().map((r) => r.ts));
		const later = harness({ db: h.db });
		later.state.now = saved + 10 * HOUR;
		later.state.box = view({
			id: BOX,
			link: "offline",
			since: later.state.now,
		});
		later.activity.start();
		expect(later.activity.state(BOX)).toEqual({
			state: "away",
			since: saved,
			lastAt: saved,
		});
		later.activity.stop();
	});

	test("a removed box is not asked again and its rows go", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 4; i++) await h.round();
		expect(h.count("activity_box_sample")).toBeGreaterThan(0);
		const asked = h.state.asked.length;
		h.link(null);
		expect(h.count("activity_box_sample")).toBe(0);
		expect(h.count("activity_box_metric")).toBe(0);
		await h.round();
		expect(h.state.asked).toHaveLength(asked);
		expect(() => h.activity.for(BOX)).toThrow(
			expect.objectContaining({ code: "NOT_FOUND" }),
		);
		expect(() => h.activity.state(BOX)).toThrow(NeoError);
		h.activity.stop();
	});

	/** `n` saved rows of the box, a minute old. */
	const history = (h: ReturnType<typeof harness>, n: number) =>
		h.db.$client.exec(
			`with recursive i(n) as (select 1 union all select n + 1 from i where n < ${n})
			 insert into activity_box_sample (box, ts, tier, kind, key) select '${BOX}', ${T0 - 60_000} - n, 'm1', 'host', 'host' from i`,
		);

	test("a long history of a removed box goes in slices, and nothing of the box is shown meanwhile", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		history(h, 20_000);
		h.link(null);
		const left = h.count("activity_box_sample");
		expect(left).toBeGreaterThan(0);
		expect(left).toBeLessThan(20_000);
		const notFound = expect.objectContaining({ code: "NOT_FOUND" });
		expect(() => h.activity.for(BOX)).toThrow(notFound);
		expect(() => h.activity.state(BOX)).toThrow(notFound);
		expect(h.activity.attention(HOME)).toEqual([]);

		// added again under the same id before the old rows are gone: not there until they are
		h.link({});
		expect(() => h.activity.for(BOX)).toThrow(notFound);
		const asked = h.state.asked.length;
		for (let i = 0; i < 200 && h.count("activity_box_sample") > 0; i += 1)
			await h.fire();
		expect(h.count("activity_box_sample")).toBe(0);
		expect(() => h.activity.for(BOX)).not.toThrow();
		await h.fire();
		expect(h.state.asked.length).toBeGreaterThan(asked);
		h.activity.stop();
	});

	test("what could not be removed goes with the hourly round", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		onTestFinished(() => void vi.useRealTimers());
		const h = harness();
		h.activity.start();
		await h.fire();
		history(h, 10);
		h.db.$client.exec(
			"create trigger boom before delete on activity_box_sample begin select raise(abort, 'boom'); end",
		);
		h.link(null);
		expect(h.errors).toHaveLength(1);
		expect(h.count("activity_box_sample")).toBeGreaterThan(0);
		h.db.$client.exec("drop trigger boom");
		vi.advanceTimersByTime(HOUR);
		expect(h.count("activity_box_sample")).toBe(0);
		h.activity.stop();
	});

	test("the rows of a box that was removed while this server was off go at the start", async () => {
		const h = harness();
		// of a minute ago: rows that are old go at the start anyway, whoever's they are
		h.db.$client.exec(
			`insert into activity_box_sample (box, ts, tier, kind, key) values ('box-000000ff', ${T0 - 60_000}, 'm1', 'host', 'host');
			 insert into activity_box_sample (box, ts, tier, kind, key) values ('${BOX}', ${T0 - 60_000}, 'm1', 'host', 'host');
			 insert into process_box_recorded (box, minute, seconds) values ('box-000000fe', ${T0 - 60_000}, 60);`,
		);
		h.activity.start();
		expect(
			h.db.$client.prepare("select box from activity_box_sample").pluck().all(),
		).toEqual([BOX]);
		expect(h.count("process_box_recorded")).toBe(0);
		h.activity.stop();
	});

	// "Away" and "old" are not only words: no call gives the last values as if they were current.
	test.each([
		["does not answer", new NeoError("UNAVAILABLE", "did not answer"), "away"],
		["no longer knows the question", new NeoError("INVALID", "Unknown"), "old"],
	])(
		"a box that stays connected and %s has no numbers left to give",
		async (_name, failure, is) => {
			const h = harness();
			h.activity.start();
			await h.fire();
			for (let i = 0; i < 3; i++) await h.round();
			const service = h.activity.for(BOX);
			expect(service.snapshot()).not.toBeNull();
			expect(service.hardwareSnapshot()).not.toBeNull();
			h.state.answer = () => failure;
			h.state.now += BOX_SILENCE_MS + 1000;
			// asked before the box's next round came
			if (is === "away") {
				const asked = h.activity.for(BOX);
				expect(asked.snapshot()).toBeNull();
				expect(asked.hardwareSnapshot()).toBeNull();
				await expect(asked.system()).rejects.toMatchObject({
					code: "UNAVAILABLE",
				});
			}
			await h.round();
			expect(h.activity.state(BOX).state).toBe(is);
			expect(h.activity.for(BOX).snapshot()).toBeNull();
			expect(h.activity.for(BOX).hardwareSnapshot()).toBeNull();
			h.activity.stop();
		},
	);

	// Whether a box is live is how long ago it answered, and setting the time of day is not a length of time.
	test.each([
		["back", -HOUR],
		["forward", HOUR],
	])(
		"the clock set %s by an hour: a talking box stays live, a quiet one is away as soon",
		async (_way, by) => {
			const h = harness();
			h.activity.start();
			await h.fire();
			for (let i = 0; i < 3; i++) await h.round();
			const unit = () =>
				h.activity
					.for(BOX)
					.snapshot()
					?.rows.find((r) => r.kind === "unit");
			h.setClock(by);
			expect(h.activity.state(BOX).state).toBe("live");
			expect(unit()).toBeDefined();
			const asked = h.state.asked.length;
			await h.round();
			await h.round();
			expect(h.activity.state(BOX).state).toBe("live");
			// read on from where it was, not like a first time, and its facts are asked for as before
			expect(unit()?.cpuPct).toBeGreaterThan(0);
			expect(h.state.asked.slice(asked)).toContain(true);
			h.state.answer = () => new NeoError("UNAVAILABLE", "did not answer");
			for (let i = 0; i < 4; i++) await h.round();
			expect(h.activity.state(BOX).state).toBe("away");
			expect(h.activity.for(BOX).snapshot()).toBeNull();
			h.activity.stop();
		},
	);

	test("a clock set back while a box is quiet does not keep it live", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 3; i++) await h.round();
		h.state.answer = () => new NeoError("UNAVAILABLE", "did not answer");
		h.setClock(-HOUR);
		for (let i = 0; i < 20; i++) await h.round();
		expect(h.activity.state(BOX).state).toBe("away");
		expect(h.activity.for(BOX).snapshot()).toBeNull();
		h.activity.stop();
	});

	test("a page that is open on a silent box is told that there are no numbers", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 3; i++) await h.round();
		const events: ActivityLiveEvent[] = [];
		const stop = h.activity.for(BOX).subscribe((event) => events.push(event));
		h.state.answer = () => new NeoError("UNAVAILABLE", "did not answer");
		for (let i = 0; i < 4; i++) await h.round();
		expect(events.at(-1)).toEqual({ kind: "snapshot", latest: null });
		// once, not at every round that brings nothing
		const told = events.length;
		await h.round();
		expect(events).toHaveLength(told);
		// and it gets the numbers again when the box is back, the first ones without rates
		h.state.answer = undefined;
		await h.round();
		expect(h.activity.for(BOX).snapshot()).not.toBeNull();
		stop();
		h.activity.stop();
	});

	test("a box whose clock of rates started again is read like a first time", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 3; i++) await h.round();
		h.state.answer = () => {
			const restarted = reading(h.state.seconds, h.state.now, {
				monotonicMs: 500,
			});
			return {
				...restarted,
				host: restarted.host && { ...restarted.host, cpuPercent: 99 },
			};
		};
		await h.round();
		// shown, as a first reading is, and nothing of it saved
		const shown = h.activity.for(BOX).snapshot();
		expect(shown?.rows.find((r) => r.kind === "host")?.cpuPct).toBe(99);
		h.state.answer = undefined;
		for (let i = 0; i < 3; i++) await h.round();
		// what was added up is written
		h.link({ link: "offline", since: h.state.now });
		const saved = h.rows("kind = 'host'").map((r) => r.cpu);
		expect(saved.length).toBeGreaterThan(0);
		expect([...new Set(saved)]).toEqual([40]);
		h.activity.stop();
	});

	test("facts the box could not read leave a hole, not the old ones again", async () => {
		const h = harness();
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 3; i++) await h.round();
		const disks = () =>
			h.activity
				.for(BOX)
				.snapshot()
				?.rows.filter((r) => r.kind === "disk");
		expect(disks()).toHaveLength(1);
		// the box was asked for its facts and could not say them, as with a mount that hangs
		h.state.answer = (asked) =>
			reading(h.state.seconds, h.state.now, asked ? { facts: null } : {});
		await h.round();
		await h.round();
		expect(disks()).toEqual([]);
		await expect(h.activity.for(BOX).system()).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		h.activity.stop();
	});

	test("an answer that comes after the box was removed is dropped", async () => {
		const h = harness();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.state.answer = () =>
			held.then(() => reading(0, T0)) as unknown as BoxActivityReading;
		h.activity.start();
		await h.fire();
		h.link(null);
		release();
		await h.fire();
		expect(h.count("activity_box_sample")).toBe(0);
		expect(h.pending).toHaveLength(0);
	});

	test("an answer that comes after the box went offline is not shown as current", async () => {
		const h = harness();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.state.answer = () =>
			held.then(() => reading(0, T0)) as unknown as BoxActivityReading;
		h.activity.start();
		await h.fire();
		h.link({ link: "offline", since: h.state.now });
		release();
		await h.fire();
		expect(h.activity.for(BOX).snapshot()).toBeNull();
		h.activity.stop();
	});
});

describe("a full file system of a second box", () => {
	const full = (h: ReturnType<typeof harness>, used: number) => {
		h.state.answer = (asked) =>
			reading(h.state.seconds, h.state.now, {
				...(asked
					? {
							facts: {
								...facts(),
								mounts: [
									{
										mount: "/srv",
										fstype: "ext4",
										totalBytes: 100,
										usedBytes: used,
									},
								],
							},
						}
					: {}),
			});
	};

	test("is told while the box is there, kept with its age while it is away, and gone with the box", async () => {
		const h = harness();
		full(h, 90);
		h.activity.start();
		await h.fire();
		expect(h.activity.attention(HOME)).toMatchObject([
			{ level: "warn", title: "/srv on second-box is 90 % full" },
		]);
		expect(h.activity.attention(HOME)[0]?.detail).not.toContain("last heard");
		h.link({ link: "offline", since: h.state.now });
		expect(h.activity.attention(HOME)[0]?.detail).toContain("last heard from");
		h.link(null);
		expect(h.activity.attention(HOME)).toEqual([]);
		h.activity.stop();
	});

	test("says when it was last heard from in the form the owner has at that moment", async () => {
		let regional: Regional = { date: "auto", time: "auto" };
		const h = harness({ regional: () => regional });
		full(h, 90);
		h.activity.start();
		await h.fire();
		h.link({ link: "offline", since: h.state.now });
		expect(h.activity.attention(HOME)[0]?.detail).toContain(
			"2027-01-15 08:00 UTC",
		);
		regional = { date: "mdy", time: "12h" };
		expect(h.activity.attention(HOME)[0]?.detail).toContain(
			"Jan 15, 2027 8:00 AM UTC",
		);
		h.activity.stop();
	});

	test("names the mount for Home only: a program reads a file system, and the owner's name of the box", async () => {
		const h = harness();
		full(h, 90);
		h.activity.start();
		await h.fire();
		const [item] = h.activity.attention({ panel: false });
		expect(item?.title).toBe("A file system on second-box is 90 % full");
		expect(JSON.stringify(item)).not.toContain("/srv");
		h.activity.stop();
	});

	test("the file systems it told are there for the Disk app, with their age while it is away", async () => {
		const h = harness();
		full(h, 90);
		h.activity.start();
		expect(h.activity.list()).toEqual([{ id: BOX, name: "second-box" }]);
		await h.fire();
		const told = h.activity.filesystems(BOX);
		expect(told.state).toBe("live");
		expect(told.mounts).toMatchObject([{ mount: "/srv", fstype: "ext4" }]);
		const at = told.asOf;
		expect(at).toEqual(expect.any(Number));
		h.link({ link: "offline", since: h.state.now });
		expect(h.activity.filesystems(BOX)).toMatchObject({
			state: "away",
			asOf: at,
			mounts: [{ mount: "/srv" }],
		});
		h.link({ link: "mismatch", since: h.state.now });
		expect(h.activity.filesystems(BOX).state).toBe("old");
		h.link(null);
		expect(h.activity.list()).toEqual([]);
		expect(() => h.activity.filesystems(BOX)).toThrow("There is no such box");
		h.activity.stop();
	});

	test("goes when it was made room", async () => {
		const h = harness();
		full(h, 97);
		h.activity.start();
		await h.fire();
		expect(h.activity.attention(HOME)[0]?.level).toBe("error");
		full(h, 20);
		await h.round();
		expect(h.activity.attention(HOME)).toEqual([]);
		h.activity.stop();
	});

	test("is still known after a restart of this server while the box is away", async () => {
		const h = harness();
		full(h, 90);
		h.activity.start();
		await h.fire();
		for (let i = 0; i < 4; i++) await h.round();
		h.activity.stop();
		const later = harness({ db: h.db });
		later.state.now = h.state.now + HOUR;
		later.state.box = view({
			id: BOX,
			link: "offline",
			since: later.state.now,
		});
		later.activity.start();
		expect(later.activity.attention(HOME)).toMatchObject([
			{ title: "/srv on second-box is 90 % full" },
		]);
		expect(later.activity.attention(HOME)[0]?.detail).toContain(
			"last heard from",
		);
		later.activity.stop();
	});
});

describe("a second box that is slow, hung or lying", () => {
	const boxes: TestBox[] = [];
	afterEach(async () => {
		for (const box of boxes.splice(0)) await box.stop();
	});

	/** The real agent and connection, with `activity.read` answered by `answer` instead, unchecked by the agent. */
	async function boxThatSays(answer: () => Promise<unknown>) {
		const box = await startTestBox({
			// pings every 20 ms: a control session that answers none for 300 ms is closed
			timing: { pingIntervalMs: 20, pingDeadMs: 300 },
			agentOps: (real) => ({
				...real,
				defs: {
					...AGENT_OPS,
					"activity.read": {
						...ACTIVITY_OPS["activity.read"],
						result: z.unknown(),
					},
				} as unknown as typeof real.defs,
				handlers: { ...real.handlers, "activity.read": answer as never },
			}),
		});
		boxes.push(box);
		const links: string[] = [];
		box.connection.onState((s) => links.push(s.link));
		return { box, links };
	}

	function panel(box: TestBox) {
		const db = openDb(":memory:");
		runMigrations(db);
		const { timers, fire } = manualTimers();
		const views = [view({ id: "local" as BoxId }), view({ id: BOX })];
		let asked = 0;
		const activity = new BoxActivity({
			db,
			boxes: {
				list: () => views,
				connection: () => {
					asked += 1;
					return box.connection;
				},
				onChange: () => () => {},
			},
			clock: Date.now,
			timers,
			onError: () => {},
		});
		return { db, activity, fire, asked: () => asked };
	}

	/** This server's own Activity beside it: its rounds must go on. */
	async function ownRounds() {
		const db = openDb(":memory:");
		runMigrations(db);
		const { createActivity } = await import("./wiring.js");
		const { createHost } = await import("@neo/host");
		const metrics = createMockMetrics();
		const latest = await metrics.sample();
		const { timers, fire } = manualTimers();
		const wiring = createActivity({
			db,
			host: createHost({ NEO_HOST: "mock" }),
			metrics: { snapshot: () => ({ latest }) as never },
			docker: true,
			machines: true,
			version: "1.0.0",
			timers,
			onError: () => {},
		});
		return { service: wiring.service, fire };
	}

	test("while it does not answer, the connection stays, other questions are answered and this server's rounds go on", async () => {
		const { box, links } = await boxThatSays(() => new Promise(() => {}));
		const second = panel(box);
		const own = await ownRounds();
		const rounds: number[] = [];
		own.service.subscribe((e) => {
			if (e.kind === "delta") rounds.push(e.snapshot.at);
		});
		own.service.start();
		second.activity.start();
		await second.fire();
		// long enough for many missed pings, had the hung question held the session up
		for (let i = 0; i < 10; i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			await own.fire();
			await second.fire();
		}
		expect(rounds.length).toBeGreaterThanOrEqual(8);
		await expect(box.connection.request("box.info", {})).resolves.toMatchObject(
			{
				hostName: "box-2",
			},
		);
		expect(box.connection.state.link).toBe("online");
		expect(links).toEqual([]);
		expect(second.asked()).toBe(1);
		second.activity.stop();
		own.service.stop();
	});

	test.each([
		["nonsense", "not a reading"],
		["a list without end", { containers: Array(5000).fill({}) }],
		[
			"a name that is a terminal escape",
			reading(0, T0, {
				containers: [
					{
						id: "a",
						name: "\u001b]0;x\u0007",
						stack: null,
						project: null,
						service: null,
						state: "running",
						networkMode: null,
					},
				],
			}),
		],
		["no answer at all", null],
	])("an answer of %s is as good as none", async (_what, answer) => {
		const { box, links } = await boxThatSays(async () => answer);
		const second = panel(box);
		second.activity.start();
		await second.fire();
		for (let i = 0; i < 5; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			await second.fire();
		}
		expect(second.asked()).toBeGreaterThan(1);
		expect(second.activity.for(BOX).snapshot()).toBeNull();
		expect(
			second.db.$client
				.prepare("select count(*) from activity_box_sample")
				.pluck()
				.get(),
		).toBe(0);
		expect(box.connection.state.link).toBe("online");
		expect(links).toEqual([]);
		second.activity.stop();
	});
});
