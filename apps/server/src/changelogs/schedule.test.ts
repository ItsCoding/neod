import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	createChangelogScheduler,
	LAST_RUN_KEY,
	nextRun,
	plannedBefore,
	readSchedule,
	SCHEDULE_KEY,
	writeSchedule,
} from "./schedule.js";

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});

const Z = "UTC";
/** 2026-11-22 is a Sunday. */
const at = (day: number, h: number, m = 0) => Date.UTC(2026, 10, day, h, m, 0);
const SUNDAY_6 = at(22, 6);

function setup(now: number) {
	const db = openDb(":memory:");
	opened.push(db);
	runMigrations(db);
	const state = {
		now,
		starts: 0,
		busy: false,
		fail: false,
		errors: [] as string[],
	};
	const scheduler = createChangelogScheduler({
		db,
		clock: () => state.now,
		zone: () => Z,
		start: async () => {
			if (state.busy)
				throw new NeoError("CONFLICT", "A changelog run is already going");
			if (state.fail) throw new Error("boom");
			state.starts += 1;
		},
		onError: (what) => state.errors.push(what),
	});
	const stored = (key: string) =>
		JSON.parse(
			db.$client
				.prepare("select value from setting where key = ?")
				.pluck()
				.get(key) as string,
		);
	return { db, state, scheduler, stored };
}

describe("the schedule setting", () => {
	test("the default is on, Sunday 06:00; garbage in the setting is the default too", () => {
		const { db } = setup(SUNDAY_6);
		expect(readSchedule(db)).toEqual({
			enabled: true,
			weekday: "sun",
			time: "06:00",
		});
		db.$client
			.prepare("insert into setting (key, value, updated_at) values (?, ?, 1)")
			.run(SCHEDULE_KEY, JSON.stringify({ enabled: "yes", weekday: "funday" }));
		expect(readSchedule(db)).toEqual({
			enabled: true,
			weekday: "sun",
			time: "06:00",
		});
	});

	test("planned and next times follow the weekday and the zone; off has none", () => {
		const sched = { enabled: true, weekday: "sun", time: "06:00" } as const;
		expect(plannedBefore(sched, at(22, 6, 30), Z)).toBe(SUNDAY_6);
		expect(plannedBefore(sched, at(22, 5, 59), Z)).toBe(at(15, 6));
		expect(nextRun(sched, at(22, 6, 30), Z)).toBe(at(29, 6));
		expect(nextRun(sched, at(22, 5, 0), Z)).toBe(SUNDAY_6);
		expect(
			plannedBefore({ ...sched, enabled: false }, at(22, 7), Z),
		).toBeNull();
		expect(nextRun({ ...sched, enabled: false }, at(22, 7), Z)).toBeNull();
		// the host's own zone decides: 06:00 in Berlin (UTC+1 in November) is 05:00 UTC
		expect(plannedBefore(sched, at(22, 6, 30), "Europe/Berlin")).toBe(
			at(22, 5),
		);
	});

	test("setting a schedule stores it, and what was planned before now is not owed", async () => {
		const { db, state, scheduler, stored } = setup(at(22, 9));
		writeSchedule(
			db,
			{ enabled: true, weekday: "sun", time: "08:00" },
			state.now,
			Z,
		);
		expect(readSchedule(db)).toEqual({
			enabled: true,
			weekday: "sun",
			time: "08:00",
		});
		expect(stored(LAST_RUN_KEY)).toBe(at(22, 8));
		expect(await scheduler.tick()).toBe("none");
		expect(state.starts).toBe(0);
		expect(() =>
			writeSchedule(
				db,
				{ enabled: true, weekday: "xxx", time: "08:00" } as never,
				1,
				Z,
			),
		).toThrow(/valid schedule/);
	});
});

describe("the scheduler", () => {
	test("the first look owes nothing; the planned time after it starts one run, once", async () => {
		const { state, scheduler } = setup(at(21, 12));
		expect(await scheduler.tick()).toBe("none");
		state.now = at(22, 5, 59);
		expect(await scheduler.tick()).toBe("none");
		state.now = SUNDAY_6 + 30_000;
		expect(await scheduler.tick()).toBe("started");
		expect(await scheduler.tick()).toBe("none");
		state.now = at(22, 18);
		expect(await scheduler.tick()).toBe("none");
		expect(state.starts).toBe(1);
		// next week
		state.now = at(29, 6, 1);
		expect(await scheduler.tick()).toBe("started");
		expect(state.starts).toBe(2);
	});

	test("a run missed while neod was down is made once if it is within 24 hours, and let go after that", async () => {
		const { state, scheduler, stored } = setup(at(21, 12));
		await scheduler.tick();
		// neo was down at 06:00 and is back at 10:30
		state.now = at(22, 10, 30);
		expect(await scheduler.tick()).toBe("started");
		expect(await scheduler.tick()).toBe("none");
		// down over Sunday 29 and back on Tuesday 1 December: that planned time is over 24 hours old
		state.now = at(31, 12);
		expect(await scheduler.tick()).toBe("late");
		expect(stored(LAST_RUN_KEY)).toBe(at(29, 6));
		expect(await scheduler.tick()).toBe("none");
		expect(state.starts).toBe(1);
	});

	test("a run that is still going waits for the next tick; any other failure lets the time go and is reported", async () => {
		const { state, scheduler } = setup(at(21, 12));
		await scheduler.tick();
		state.now = SUNDAY_6 + 60_000;
		state.busy = true;
		expect(await scheduler.tick()).toBe("waiting");
		expect(await scheduler.tick()).toBe("waiting");
		state.busy = false;
		expect(await scheduler.tick()).toBe("started");
		state.now = at(29, 6, 1);
		state.fail = true;
		expect(await scheduler.tick()).toBe("late");
		expect(state.errors).toEqual([
			"the scheduled changelog run could not start",
		]);
		state.fail = false;
		expect(await scheduler.tick()).toBe("none");
	});

	test("off means no run, and switching it on does not catch up", async () => {
		const { db, state, scheduler } = setup(at(21, 12));
		writeSchedule(
			db,
			{ enabled: false, weekday: "sun", time: "06:00" },
			state.now,
			Z,
		);
		state.now = at(22, 7);
		expect(await scheduler.tick()).toBe("none");
		writeSchedule(
			db,
			{ enabled: true, weekday: "sun", time: "06:00" },
			state.now,
			Z,
		);
		expect(await scheduler.tick()).toBe("none");
		expect(state.starts).toBe(0);
	});
});

describe("the catch-up gate", () => {
	test("a run missed while neod was down waits for the gate, then happens once", async () => {
		const db = openDb(":memory:");
		opened.push(db);
		runMigrations(db);
		let open = false;
		let starts = 0;
		let now = SUNDAY_6 - 24 * 3_600_000;
		const scheduler = createChangelogScheduler({
			db,
			clock: () => now,
			zone: () => Z,
			start: async () => {
				starts += 1;
			},
			gate: () => open,
		});
		// the first look (the setting is stored on it) owes nothing; then a Sunday is missed
		open = true;
		await scheduler.tick();
		open = false;
		now = SUNDAY_6 + 3_600_000;
		expect(await scheduler.tick()).toBe("none");
		expect(starts).toBe(0);
		open = true;
		expect(await scheduler.tick()).toBe("started");
		expect(await scheduler.tick()).toBe("none");
		expect(starts).toBe(1);
	});
});
