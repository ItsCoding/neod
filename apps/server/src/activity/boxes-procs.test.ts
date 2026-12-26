import type {
	BoxId,
	BoxView,
	ProcDetails,
	ProcessesOverviewEvent,
	ProcSampleResult,
} from "@neo/shared";
import { NeoError, PROCESS_HISTORY_KEEP_MS } from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { BoxActivity } from "./boxes.js";
import { historyTimeline, historyTop } from "./procs/history-query.js";
import type * as recorder from "./procs/recorder.js";

/** What every recorder of this file was made with. */
const made = vi.hoisted(() => [] as unknown[]);
vi.mock("./procs/recorder.js", async (load) => {
	const real = await load<typeof recorder>();
	class Recorder extends real.ProcessRecorder {
		constructor(deps: ConstructorParameters<typeof real.ProcessRecorder>[0]) {
			super(deps);
			made.push(deps);
		}
	}
	return { ...real, ProcessRecorder: Recorder };
});

// The processes of a second box: the panel's own sampler and recorder over what the box's helper says, into the box's own
// tables.

const BOX = "box-00000b02" as BoxId;
const T0 = 1_800_000_000_000;
const MIB = 1024 * 1024;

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
	const fire = async () => {
		for (const entry of pending.splice(0)) entry.callback();
		for (let i = 0; i < 20; i++)
			await new Promise((resolve) => setImmediate(resolve));
	};
	return { timers, fire };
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

/** One program that reads a MiB a second, as the box's helper shows it after `seconds`. */
function sample(seconds: number, describe: number[]): ProcSampleResult {
	const details: ProcDetails[] = describe.includes(42)
		? [
				{
					pid: 42,
					startTime: 7,
					user: "root",
					command: "rsync --password=[redacted] /srv /backup",
					brief: "rsync",
					scope: { kind: "unit", name: "backup.service" },
				},
			]
		: [];
	return {
		sampledAt: seconds * 1000,
		monotonicMs: seconds * 1000,
		cpuCount: 4,
		memTotalBytes: 8000 * MIB,
		totalProcesses: 1,
		truncated: false,
		processes: [
			{
				pid: 42,
				startTime: 7,
				ppid: 1,
				name: "rsync",
				ticks: seconds * 10,
				rssBytes: MIB,
				kernel: false,
				faults: 0,
				childFaults: 0,
				ended: false,
				io: { readBytes: seconds * MIB, writeBytes: 0 },
			},
		],
		details,
	};
}

function harness(o: { db?: ReturnType<typeof openDb> } = {}) {
	const db = o.db ?? openDb(":memory:");
	if (!o.db) runMigrations(db);
	const state = {
		// on a minute
		now: T0 - (T0 % 60_000),
		seconds: 0,
		box: view({ id: BOX }) as BoxView | null,
		/** Answers for the process question instead of the sample. */
		answer: undefined as (() => unknown) | undefined,
		asked: [] as string[],
		/** The box no longer answers for its numbers; its processes it would still give. */
		silent: false,
	};
	let changed = () => {};
	const boxes = {
		list: () => [
			view({ id: "local" as BoxId }),
			...(state.box ? [state.box] : []),
		],
		connection: () =>
			({
				async request(op: string, args: { describe?: number[] }) {
					state.asked.push(op);
					if (op === "activity.read") {
						if (state.silent)
							throw new NeoError("UNAVAILABLE", "did not answer");
						// a box without any of its sources: only that it is there
						return {
							at: state.now,
							monotonicMs: 1000 + state.seconds * 1000,
							uptimeSeconds: state.seconds,
							threads: 4,
							host: null,
							scopes: null,
							hardware: null,
							power: null,
							powerIssue: null,
							dockerOff: true,
							containers: null,
							stats: null,
							vmOff: true,
							machines: null,
							domains: null,
						};
					}
					if (op === "activity.tcp") return { sockets: [], truncated: false };
					if (op === "activity.sockets") return { found: [], truncated: false };
					if (state.answer) return await state.answer();
					return sample(state.seconds, args.describe ?? []);
				},
			}) as never,
		onChange(callback: () => void) {
			changed = callback;
			return () => {};
		},
	};
	const rounds = manualTimers();
	const looks = manualTimers();
	const errors: unknown[] = [];
	const activity = new BoxActivity({
		db,
		boxes,
		clock: () => state.now,
		monotonic: () => state.seconds * 1000,
		timers: rounds.timers,
		processes: {
			timers: looks.timers,
			monotonic: () => state.seconds * 1000,
		},
		onError: (error) => errors.push(error),
	});
	/** Lets `seconds` pass and runs the next look at the box's processes. */
	const look = async (seconds = 10) => {
		state.now += seconds * 1000;
		state.seconds += seconds;
		await rounds.fire();
		await looks.fire();
	};
	const link = (patch: Partial<BoxView> | null) => {
		state.box = patch === null ? null : view({ id: BOX, ...patch });
		changed();
	};
	const events: ProcessesOverviewEvent[] = [];
	const watch = () =>
		activity
			.processes(BOX)
			.watch("session", "processes", (e) => events.push(e));
	const count = (table: string) =>
		db.$client.prepare(`select count(*) from ${table}`).pluck().get() as number;
	const minutes = () =>
		db.$client
			.prepare("select minute from process_box_recorded order by minute")
			.pluck()
			.all() as number[];
	return {
		db,
		state,
		activity,
		errors,
		look,
		link,
		events,
		watch,
		count,
		minutes,
		start: state.now,
	};
}

describe("the processes of a second box", () => {
	test("are recorded into the box's tables only, with the redacted brief", async () => {
		const h = harness();
		h.activity.start();
		for (let i = 0; i < 20; i++) await h.look();
		expect(h.errors).toEqual([]);
		expect(h.count("process_recorded")).toBe(0);
		expect(h.count("process_minute")).toBe(0);
		expect(h.count("share_minute")).toBe(0);
		expect(h.minutes().length).toBeGreaterThanOrEqual(2);
		const row = h.db.$client
			.prepare(
				"select box, app, program, command, read_bytes as bytes from process_box_minute order by minute desc limit 1",
			)
			.get() as { box: string; command: string; bytes: number };
		expect(row.box).toBe(BOX);
		expect(row.command).toBe("rsync");
		expect(row.bytes).toBeGreaterThan(30 * MIB);
		const range = { from: h.start, to: h.state.now };
		const top = await historyTop(h.db, range, h.state.now, { box: BOX });
		expect(top.users[0]).toMatchObject({ command: "rsync" });
		expect(top.shares).toEqual([]);
		expect(top.shareSeconds).toBe(0);
		expect(await historyTop(h.db, range, h.state.now)).toMatchObject({
			users: [],
			recordedMinutes: 0,
		});
		const bars = await historyTimeline(
			h.db,
			{ ...range, step: 1 },
			h.state.now,
			{ box: BOX },
		);
		expect(bars.bars.some((b) => b.recordedMinutes > 0)).toBe(true);
		h.activity.stop();
	});

	test("a watcher gets the box's list, without anything about a NAS", async () => {
		const h = harness();
		h.activity.start();
		const stop = h.watch();
		for (let i = 0; i < 4; i++) await h.look(3);
		const last = h.events.at(-1);
		expect(last?.kind).toBe("sample");
		if (last?.kind !== "sample") return;
		expect(last.processes.map((p) => p.pid)).toContain(42);
		expect(last.shares).toEqual([]);
		expect(last.answer).toMatchObject({
			share: null,
			who: null,
			openNames: [],
		});
		stop();
		h.activity.stop();
	});

	test("while the box is away it is not asked, the list is gone and the history has a hole", async () => {
		const h = harness();
		h.activity.start();
		h.watch();
		for (let i = 0; i < 14; i++) await h.look();
		const went = h.state.now;
		h.link({ link: "offline", since: went });
		h.state.asked.length = 0;
		for (let i = 0; i < 40; i++) await h.look();
		expect(h.state.asked).toEqual([]);
		expect(h.events.at(-1)).toMatchObject({
			kind: "unavailable",
			message: "second-box is away",
		});
		const back = h.state.now;
		h.link({ link: "online", since: back });
		for (let i = 0; i < 14; i++) await h.look();
		expect(h.events.at(-1)?.kind).toBe("sample");
		// nothing was written for the minutes it was away
		expect(h.minutes().filter((m) => m > went && m < back - 60_000)).toEqual(
			[],
		);
		expect(h.minutes().some((m) => m > back)).toBe(true);
		// the first look back counts nothing: no minute holds what the program read in the whole time
		for (const bytes of h.db.$client
			.prepare("select read_bytes from process_box_minute")
			.pluck()
			.all() as number[])
			expect(bytes).toBeLessThanOrEqual(61 * MIB);
		h.activity.stop();
	});

	test("a box that stops answering for its numbers has no process list either", async () => {
		const h = harness();
		h.activity.start();
		const stop = h.watch();
		for (let i = 0; i < 8; i++) await h.look();
		expect(h.events.at(-1)?.kind).toBe("sample");
		h.state.silent = true;
		for (let i = 0; i < 12; i++) await h.look();
		expect(h.activity.state(BOX).state).toBe("away");
		expect(h.events.at(-1)).toMatchObject({
			kind: "unavailable",
			message: "second-box is away",
		});
		const recorded = h.minutes().length;
		for (let i = 0; i < 12; i++) await h.look();
		expect(h.minutes()).toHaveLength(recorded);
		stop();
		h.activity.stop();
	});

	test("an answer that took longer than a look makes no rate over the hole", async () => {
		const h = harness();
		h.activity.start();
		for (let i = 0; i < 7; i++) await h.look();
		h.state.answer = () => {
			throw new NeoError("UNAVAILABLE", "second-box did not answer in time");
		};
		for (let i = 0; i < 6; i++) await h.look();
		h.state.answer = undefined;
		for (let i = 0; i < 14; i++) await h.look();
		for (const bytes of h.db.$client
			.prepare("select read_bytes from process_box_minute")
			.pluck()
			.all() as number[])
			expect(bytes).toBeLessThanOrEqual(61 * MIB);
		h.activity.stop();
	});

	test.each([
		["INVALID", "Update second-box to see its processes"],
		["UNAVAILABLE", "The processes of second-box could not be read"],
	] as const)(
		"a refusal of the box (%s) is said in this server's words",
		async (code, message) => {
			const h = harness();
			h.state.answer = () => {
				throw new NeoError(code, "/proc/1/cmdline --password=hunter2");
			};
			h.activity.start();
			h.watch();
			for (let i = 0; i < 3; i++) await h.look(3);
			expect(h.events.at(-1)).toMatchObject({ kind: "unavailable", message });
			expect(JSON.stringify(h.events)).not.toContain("hunter2");
			expect(JSON.stringify(h.errors)).not.toContain("hunter2");
			h.activity.stop();
		},
	);

	test("what is older than 7 days goes, also for a box that stays away, and nothing newer", async () => {
		const h = harness();
		const old = h.state.now - PROCESS_HISTORY_KEEP_MS - 120_000;
		const recent = h.state.now - 3_600_000;
		for (const minute of [old, recent])
			h.db.$client.exec(
				`insert into process_box_recorded (box, minute, seconds) values ('${BOX}', ${minute}, 60);
				 insert into process_box_minute (box, minute, app_kind, app, program, read_bytes, write_bytes)
				 values ('${BOX}', ${minute}, 'host', 'host', 'p', 1, 2);`,
			);
		h.state.box = view({ id: BOX, link: "offline" });
		h.activity.start();
		expect(h.minutes()).toEqual([recent]);
		expect(h.count("process_box_minute")).toBe(1);
		h.activity.stop();
	});

	// The store drops old rows when it saves new ones, and a box that is away saves none.
	test("its Activity history ages out too, each step by its own age", async () => {
		const h = harness();
		const day = 24 * 3_600_000;
		const kept = [
			["m1", day - 120_000],
			["m5", 7 * day - 120_000],
			["m30", 30 * day - 120_000],
		] as const;
		const gone = [
			["m1", day + 120_000],
			["m5", 7 * day + 120_000],
			["m30", 30 * day + 120_000],
		] as const;
		for (const [tier, age] of [...kept, ...gone]) {
			const at = h.state.now - age;
			h.db.$client.exec(
				`insert into activity_box_sample (box, ts, tier, kind, key) values ('${BOX}', ${at}, '${tier}', 'host', 'host');
				 insert into activity_box_metric (box, series, tier, at, value) values ('${BOX}', 'cpu', '${tier}', ${at}, 1);`,
			);
		}
		h.state.box = view({ id: BOX, link: "offline" });
		h.activity.start();
		const left = (table: string, column: string) =>
			h.db.$client
				.prepare(`select tier from ${table} order by ${column} desc`)
				.pluck()
				.all();
		expect(left("activity_box_sample", "ts")).toEqual(["m1", "m5", "m30"]);
		expect(left("activity_box_metric", "at")).toEqual(["m1", "m5", "m30"]);
		h.activity.stop();
	});

	// The box's own agent cuts its list; the panel does not count on that.
	test("more processes than a server has are counted, not followed", async () => {
		const h = harness();
		h.state.answer = () => {
			const one = sample(h.state.seconds, []);
			return {
				...one,
				totalProcesses: 1,
				processes: Array.from({ length: 6000 }, (_, i) => ({
					...one.processes[0],
					pid: i + 1,
					startTime: i + 1,
				})),
			};
		};
		h.activity.start();
		const stop = h.watch();
		for (let i = 0; i < 3; i++) await h.look(3);
		const last = h.events.at(-1);
		expect(last).toMatchObject({ totalProcesses: 6000, truncated: true });
		stop();
		h.activity.stop();
	});

	// What a box says its processes are is its own choice, so what is kept of them has a limit of its own, far below this
	// server's: a minute adds up 8,000 and as many are remembered.
	test("a box that names new processes without end has 8,000 of a minute added up", async () => {
		const h = harness();
		let looks = 0;
		h.state.answer = () => {
			looks += 1;
			const one = sample(h.state.seconds, []);
			return {
				...one,
				totalProcesses: 4000,
				// only ever processes not seen before, each of which has read 1 MiB
				processes: Array.from({ length: 4000 }, (_, i) => ({
					...one.processes[0],
					pid: looks * 10_000 + i,
					startTime: looks * 10_000 + i,
					name: "crowd",
					io: { readBytes: MIB, writeBytes: 0 },
				})),
				details: [],
			};
		};
		h.activity.start();
		for (let i = 0; i < 8; i++) await h.look();
		const read = h.db.$client
			.prepare(
				"select sum(read_bytes) from process_box_minute where minute = (select min(minute) from process_box_minute)",
			)
			.pluck()
			.get() as number;
		// the minute saw five looks and more of 4,000 new processes each; it adds up 8,000 of them
		expect(read).toBeGreaterThan(0);
		expect(read).toBeLessThanOrEqual(8000 * MIB);
		h.activity.stop();
	});

	// How many are remembered from one minute to the next shows in nothing but memory, so what the recorder is made with
	// is looked at itself; what it does with the number is in recorder.test.ts.
	test("a box's recorder is made with the box's limits", () => {
		made.length = 0;
		const h = harness();
		h.activity.start();
		expect(made).toHaveLength(1);
		expect(made[0]).toMatchObject({
			maxRemembered: 8000,
			maxPerMinute: 8000,
		});
		h.activity.stop();
	});

	test("a removed box is not asked again", async () => {
		const h = harness();
		h.activity.start();
		for (let i = 0; i < 14; i++) await h.look();
		h.link(null);
		h.state.asked.length = 0;
		for (let i = 0; i < 4; i++) await h.look();
		expect(h.state.asked).toEqual([]);
		expect(h.count("process_box_recorded")).toBe(0);
		expect(h.count("process_box_minute")).toBe(0);
		expect(() => h.activity.processes(BOX)).toThrow(NeoError);
		h.activity.stop();
	});
});
