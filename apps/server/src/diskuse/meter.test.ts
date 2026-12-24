import type { DiskCounters } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { advance, type MeterInterval, MeterState } from "./meter.js";

// The step from one look to the next (plan 2.3 and 2.4): every byte once, none below zero, none lost to a restart or a clock.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 9, 1, 12);

interface Io {
	[dev: string]: [read: number, write: number];
}
interface Group {
	io: Io | null;
	id?: number;
}

interface Look {
	up: number;
	boot?: string;
	disks?: Record<string, [read: number, write: number, seq?: number]>;
	groups?: Record<string, Group>;
	truncated?: boolean;
}

const counters = (look: Look): DiskCounters => ({
	bootId: look.boot ?? "boot-1",
	uptimeMs: look.up,
	disks: Object.entries(look.disks ?? {}).map(([name, [read, write, seq]]) => ({
		name,
		seq: seq ?? 1,
		sizeBytes: 1000,
		readBytes: read,
		writeBytes: write,
	})),
	groups: Object.entries(look.groups ?? {}).map(([path, g]) => ({
		path,
		id: g.id ?? 7,
		io:
			g.io &&
			Object.entries(g.io).map(([dev, [read, write]]) => ({
				dev,
				layer: dev.startsWith("dm-") ? ("crypt" as const) : ("disk" as const),
				readBytes: read,
				writeBytes: write,
			})),
	})),
	truncated: look.truncated ?? false,
});

const everything = () => true;

/** Runs looks one after the other; `wall` follows the uptime unless a look says otherwise. */
function run(
	looks: (Look & { wall?: number })[],
	named: (path: string) => boolean = everything,
) {
	let state: MeterState | null = null;
	const intervals: MeterInterval[] = [];
	let held = 0;
	let refused = 0;
	for (const look of looks) {
		const step: ReturnType<typeof advance> = advance(
			state,
			counters(look),
			look.wall ?? START + look.up,
			named,
		);
		// what a restart of neod would read back
		state = MeterState.parse(JSON.parse(JSON.stringify(step.state)));
		intervals.push(...step.intervals);
		if (step.held) held += 1;
		if (step.refused) refused += 1;
	}
	return { intervals, held, refused, state: state as MeterState };
}

const sum = (
	intervals: MeterInterval[],
	pick: (i: MeterInterval) => { read: number; write: number }[],
) =>
	intervals.flatMap(pick).reduce(
		(total, b) => ({
			read: total.read + b.read,
			write: total.write + b.write,
		}),
		{ read: 0, write: 0 },
	);

const app = (intervals: MeterInterval[], path: string) =>
	sum(intervals, (i) => i.groups.filter((g) => g.path === path));
const ended = (intervals: MeterInterval[]) =>
	sum(intervals, (i) => [i.endedRest]);
const other = (intervals: MeterInterval[]) =>
	sum(intervals, (i) => [i.hostRest]);
const system = (intervals: MeterInterval[]) =>
	sum(intervals, (i) => [i.systemRest]);
const drive = (intervals: MeterInterval[], name = "sda") =>
	sum(intervals, (i) => i.drives.filter((d) => d.name === name));
/** All rows of all intervals. */
const rows = (intervals: MeterInterval[]) =>
	sum(intervals, (i) => [...i.groups, i.endedRest, i.hostRest, i.systemRest]);

const SERVICE = "system.slice/nginx.service";
const BOX = "system.slice/docker-abc.scope";
const VM = "machine.slice/machine-qemu.scope";

describe("advance", () => {
	test("the first reading is only the starting point", () => {
		const { intervals, state } = run([
			{
				up: HOUR,
				disks: { sda: [500, 900] },
				groups: { [SERVICE]: { io: { sda: [100, 200] } } },
			},
		]);
		expect(intervals).toEqual([]);
		expect(state.groups[SERVICE]?.io.sda).toEqual([100, 200]);
	});

	test("rows add up to the drives: apps, ended, machines' rest and what no app caused", () => {
		const look = (n: number): Look => ({
			up: HOUR + n * MIN,
			disks: { sda: [100 * n, 1000 * n] },
			groups: {
				"system.slice": { io: { sda: [50 * n, 400 * n] } },
				[SERVICE]: { io: { sda: [30 * n, 300 * n] } },
				"machine.slice": { io: { sda: [20 * n, 250 * n] } },
				[VM]: { io: { sda: [20 * n, 200 * n] } },
				"user.slice": { io: { sda: [5 * n, 100 * n] } },
			},
		});
		const { intervals } = run([look(1), look(2), look(3)]);
		expect(app(intervals, SERVICE)).toEqual({ read: 60, write: 600 });
		expect(app(intervals, VM)).toEqual({ read: 40, write: 400 });
		expect(app(intervals, "user.slice")).toEqual({ read: 10, write: 200 });
		expect(ended(intervals)).toEqual({ read: 40, write: 200 });
		// 25 and 250 outside every slice, and 0 and 50 of machine.slice outside its machines, twice
		expect(system(intervals)).toEqual({ read: 50, write: 600 });
		expect(rows(intervals)).toEqual(drive(intervals));
		expect(intervals[0]?.groups.map((g) => g.path)).not.toContain(
			"system.slice",
		);
	});

	test("a service that restarted between two looks counts from 0, its last bytes are in the rest", () => {
		const { intervals } = run([
			{
				up: 0,
				disks: { sda: [0, 1000] },
				groups: {
					"system.slice": { io: { sda: [0, 1000] } },
					[SERVICE]: { id: 7, io: { sda: [0, 900] } },
				},
			},
			{
				// 50 more by the old one before it stopped, 40 by the new one
				up: MIN,
				disks: { sda: [0, 1090] },
				groups: {
					"system.slice": { io: { sda: [0, 1090] } },
					[SERVICE]: { id: 8, io: { sda: [0, 40] } },
				},
			},
		]);
		expect(app(intervals, SERVICE).write).toBe(40);
		expect(ended(intervals).write).toBe(50);
		expect(rows(intervals).write).toBe(90);
	});

	test("a container that started and ended between two looks is in 'ended containers and builds'", () => {
		const groups = (write: number) => ({
			"system.slice": { io: { sda: [0, write] as [number, number] } },
		});
		const { intervals } = run([
			{ up: 0, disks: { sda: [0, 100] }, groups: groups(100) },
			{ up: MIN, disks: { sda: [0, 800] }, groups: groups(800) },
		]);
		// with no service that counts, the rest of system.slice is the host's other programs
		expect(other(intervals).write).toBe(700);
		const withService = run([
			{
				up: 0,
				disks: { sda: [0, 100] },
				groups: { ...groups(100), [SERVICE]: { io: {} } },
			},
			{
				up: MIN,
				disks: { sda: [0, 800] },
				groups: { ...groups(800), [SERVICE]: { io: {} } },
			},
		]);
		expect(ended(withService.intervals).write).toBe(700);
		expect(other(withService.intervals).write).toBe(0);
	});

	test("a container without a name stays in the rest, and counts for itself once it has one", () => {
		const look = (n: number): Look => ({
			up: n * MIN,
			disks: { sda: [0, 100 * n] },
			groups: {
				"system.slice": { io: { sda: [0, 100 * n] } },
				[BOX]: { io: { sda: [0, 100 * n] } },
			},
		});
		let state = advance(null, counters(look(1)), START, everything).state;
		const unnamed = advance(
			state,
			counters(look(2)),
			START + MIN,
			(path) => path !== BOX,
		);
		state = unnamed.state;
		const named = advance(
			state,
			counters(look(3)),
			START + 2 * MIN,
			everything,
		);
		expect(ended(unnamed.intervals).write).toBe(100);
		expect(app(named.intervals, BOX).write).toBe(100);
		expect(ended(named.intervals).write).toBe(0);
	});

	test("an unnamed group at the top or under machine.slice stays in 'not from one app'", () => {
		const look = (n: number): Look => ({
			up: n * MIN,
			disks: { sda: [0, 100 * n] },
			groups: {
				"odd.slice": { io: { sda: [0, 30 * n] } },
				"machine.slice": { io: { sda: [0, 50 * n] } },
				"machine.slice/other.scope": { io: { sda: [0, 50 * n] } },
				"odd.slice/below": { io: { sda: [0, 30 * n] } },
			},
		});
		const { intervals } = run(
			[look(1), look(2)],
			(path) => path !== "odd.slice" && path !== "machine.slice/other.scope",
		);
		expect(intervals[0]?.groups).toEqual([]);
		expect(system(intervals).write).toBe(100);
	});

	test("more than 20 GB a second cannot be true: the interval counts as 0, and counting goes on from it", () => {
		const huge = 8e15;
		const at = (drive: number, app: number) => ({
			disks: { sda: [0, drive] as [number, number] },
			groups: {
				"system.slice": { io: { sda: [0, app] as [number, number] } },
				[SERVICE]: { io: { sda: [0, app] as [number, number] } },
			},
		});
		const { intervals, refused, state } = run([
			{ up: HOUR, ...at(100, 100) },
			{ up: HOUR + MIN, ...at(huge, huge) },
			{ up: HOUR + 2 * MIN, ...at(huge + 500, huge + 400) },
		]);
		expect(refused).toBe(1);
		expect(drive(intervals).write).toBe(500);
		expect(app(intervals, SERVICE).write).toBe(400);
		expect(rows(intervals).write).toBe(500);
		expect(state.debt.system).toEqual({ read: 0, write: 0 });
	});

	test("a fast drive is counted: 7 GB a second for a minute", () => {
		const { intervals, refused } = run([
			{ up: HOUR, disks: { sda: [0, 0] } },
			{ up: HOUR + MIN, disks: { sda: [420e9, 420e9] } },
		]);
		expect(refused).toBe(0);
		expect(drive(intervals).write).toBe(420e9);
	});

	test("drives that are gone do not pile up in the state", () => {
		const { state } = run(
			Array.from({ length: 100 }, (_, i) => ({
				up: HOUR + i * MIN,
				disks: { [`sd${i}`]: [0, 1] as [number, number] },
			})),
		);
		expect(Object.keys(state.disks)).toHaveLength(33);
		expect(state.disks.sd99).toBeDefined();
		expect(state.disks.sd98).toBeDefined();
	});

	test("a drive pulled and plugged in again counts from 0, also in the cgroups, whatever its numbers", () => {
		const look = (n: number, seq: number, write: number): Look => ({
			up: n * MIN,
			disks: { sda: [0, 100 * n], sdb: [0, write, seq] },
			groups: { "user.slice": { io: { sdb: [0, write] } } },
		});
		for (const after of [5, 5000]) {
			const { intervals } = run([look(1, 4, 1000), look(2, 9, after)]);
			expect(drive(intervals, "sdb").write, `${after}`).toBe(after);
			expect(app(intervals, "user.slice").write, `${after}`).toBe(after);
		}
	});

	test("a drive that was not read for one look goes on where it was", () => {
		const { intervals } = run([
			{ up: 0, disks: { sda: [0, 1000], sdb: [0, 5000] } },
			{ up: MIN, disks: { sda: [0, 1000] } },
			{ up: 2 * MIN, disks: { sda: [0, 1000], sdb: [0, 5010] } },
		]);
		expect(drive(intervals, "sdb").write).toBe(10);
	});

	test("a drive that is new counts from 0", () => {
		const { intervals } = run([
			{ up: 0, disks: { sda: [0, 1000] } },
			{ up: MIN, disks: { sda: [0, 1000], sdc: [3, 70, 12] } },
		]);
		expect(drive(intervals, "sdc")).toEqual({ read: 3, write: 70 });
	});

	test("a counter that is lower than before counts 0, never below", () => {
		const look = (up: number, write: number): Look => ({
			up,
			disks: { sda: [write, write] },
			groups: {
				"user.slice": { io: { sda: [write, write] } },
			},
		});
		const { intervals } = run([look(0, 4_000_000_000), look(MIN, 12)]);
		expect(drive(intervals)).toEqual({ read: 0, write: 0 });
		expect(rows(intervals)).toEqual({ read: 0, write: 0 });
	});

	test("a child read ahead of its parent makes a debt that is paid back: the sum stays right over 100 looks", () => {
		// the parent and the drive are read a moment later than the child and see more or less of the writing in flight
		const looks: Look[] = [];
		let app_ = 0;
		let rest = 0;
		for (let n = 0; n <= 100; n += 1) {
			app_ += n === 0 ? 0 : 1000;
			rest += n === 0 ? 0 : 7;
			const skew = [0, 400, 0, 250, 900][n % 5] ?? 0;
			const child = app_ + (n === 100 ? 0 : skew);
			looks.push({
				up: n * MIN,
				disks: { sda: [0, app_ + rest] },
				groups: {
					"system.slice": { io: { sda: [0, app_] } },
					[SERVICE]: { io: { sda: [0, child] } },
				},
			});
		}
		const { intervals, state } = run(looks);
		for (const i of intervals)
			for (const b of [i.endedRest, i.systemRest, ...i.groups, ...i.drives]) {
				expect(b.write).toBeGreaterThanOrEqual(0);
				expect(b.read).toBeGreaterThanOrEqual(0);
			}
		expect(app(intervals, SERVICE).write).toBe(100_000);
		expect(ended(intervals).write - state.debt.ended.write).toBe(0);
		expect(rows(intervals).write - state.debt.ended.write).toBe(
			drive(intervals).write,
		);
	});

	test("neod restarted within the same boot: the next look covers the pause", () => {
		const { intervals } = run([
			{ up: HOUR, disks: { sda: [0, 100] } },
			{ up: 3 * HOUR, disks: { sda: [0, 900] } },
		]);
		expect(intervals).toHaveLength(1);
		expect(intervals[0]).toMatchObject({
			from: START + HOUR,
			to: START + 3 * HOUR,
			off: false,
		});
		expect(drive(intervals).write).toBe(800);
	});

	test("a new boot counts everything from 0 since the boot; the time before it was off", () => {
		const { intervals } = run([
			{
				up: 5 * HOUR,
				disks: { sda: [0, 9000] },
				groups: { "user.slice": { io: { sda: [0, 800] } } },
			},
			{
				boot: "boot-2",
				up: 10 * MIN,
				wall: START + 8 * HOUR,
				disks: { sda: [0, 300] },
				groups: { "user.slice": { io: { sda: [0, 120] } } },
			},
		]);
		const boot = START + 8 * HOUR - 10 * MIN;
		expect(intervals.map((i) => [i.off, i.from, i.to])).toEqual([
			[true, START + 5 * HOUR, boot],
			[false, boot, START + 8 * HOUR],
		]);
		expect(intervals[0]?.drives).toEqual([{ name: "sda", read: 0, write: 0 }]);
		expect(drive(intervals).write).toBe(300);
		expect(app(intervals, "user.slice").write).toBe(120);
	});

	test("three days off are filled; more than 31 days are not", () => {
		const off = (days: number) =>
			run([
				{ up: HOUR, disks: { sda: [0, 9] } },
				{
					boot: "boot-2",
					up: MIN,
					wall: START + days * DAY,
					disks: { sda: [0, 1] },
				},
			]).intervals[0];
		expect(off(3)).toMatchObject({ off: true, from: START + HOUR });
		expect(off(40)).toMatchObject({ off: true, from: START + 9 * DAY });
	});

	test("a look 62 days after the one before counts the last 31, at the same rate", () => {
		const { intervals } = run([
			{ up: 0, disks: { sda: [0, 0] } },
			{ up: 62 * DAY, disks: { sda: [0, 6200] } },
		]);
		expect(intervals[0]?.from).toBe(START + 31 * DAY);
		expect(drive(intervals).write).toBe(3100);
	});

	for (const [name, jump] of [
		["forward", 2 * HOUR],
		["back", -2 * HOUR],
	] as const)
		test(`a clock set two hours ${name} holds one look, then nothing is lost`, () => {
			const { intervals, held } = run([
				{ up: HOUR, disks: { sda: [0, 100] } },
				{
					up: HOUR + MIN,
					wall: START + HOUR + MIN + jump,
					disks: { sda: [0, 150] },
				},
				{
					up: HOUR + 2 * MIN,
					wall: START + HOUR + 2 * MIN + jump,
					disks: { sda: [0, 210] },
				},
			]);
			expect(held).toBe(1);
			expect(intervals).toHaveLength(1);
			expect(drive(intervals).write).toBe(110);
			const to = START + HOUR + 2 * MIN + jump;
			expect(intervals[0]).toMatchObject({ from: to - 2 * MIN, to });
		});

	test("a clock that keeps moving is waited for an hour at most", () => {
		const looks: (Look & { wall?: number })[] = [
			{ up: 0, disks: { sda: [0, 0] } },
		];
		for (let n = 1; n <= 61; n += 1)
			looks.push({
				up: n * MIN,
				wall: START + n * HOUR,
				disks: { sda: [0, n] },
			});
		const { intervals, held } = run(looks);
		expect(held).toBe(60);
		expect(drive(intervals).write).toBe(61);
	});

	test("a clock at 1970 after a boot is waited for, and the day is not put in 1970", () => {
		const before = { up: 5 * HOUR, disks: { sda: [0, 100] as [0, number] } };
		const boot = (up: number, wall: number, write: number) => ({
			boot: "boot-2",
			up,
			wall,
			disks: { sda: [0, write] as [0, number] },
		});
		const fixed = run([
			before,
			boot(MIN, MIN, 10),
			boot(2 * MIN, 2 * MIN, 20),
			boot(3 * MIN, START + 6 * HOUR, 30),
		]);
		expect(fixed.held).toBe(2);
		expect(drive(fixed.intervals).write).toBe(30);
		for (const i of fixed.intervals) expect(i.from).toBeGreaterThan(START);

		// it stays wrong: after an hour it is taken as it is
		const stuck = run([
			before,
			boot(MIN, MIN, 10),
			boot(61 * MIN, 61 * MIN, 20),
		]);
		expect(stuck.held).toBe(1);
		expect(drive(stuck.intervals).write).toBe(20);
		for (const i of stuck.intervals) expect(i.to - i.from).toBeGreaterThan(-1);
	});

	test("in a list that was cut short, a cgroup that is new to it is not counted from 0", () => {
		const look = (n: number, extra: boolean, truncated: boolean): Look => ({
			up: n * MIN,
			truncated,
			disks: { sda: [0, 100 * n] },
			groups: {
				"system.slice": { io: { sda: [0, 100 * n] } },
				[SERVICE]: { io: {} },
				...(extra
					? { "system.slice/big.service": { io: { sda: [0, 90_000 + n] } } }
					: {}),
			},
		});
		const { intervals } = run([
			look(1, false, true),
			look(2, true, true),
			look(3, true, false),
		]);
		expect(app(intervals, "system.slice/big.service").write).toBe(1);
		expect(rows(intervals)).toEqual(drive(intervals));
	});

	test("services without counters are the host's other programs; with counters that is empty", () => {
		const look = (n: number): Look => ({
			up: n * MIN,
			disks: { sda: [0, 100 * n] },
			groups: {
				"system.slice": { io: { sda: [0, 80 * n] } },
				[SERVICE]: { io: null },
			},
		});
		const { intervals } = run([look(1), look(2)]);
		expect(other(intervals).write).toBe(80);
		expect(ended(intervals).write).toBe(0);
		expect(system(intervals).write).toBe(20);
	});

	test("a cgroup whose io.stat could not be read keeps what it had", () => {
		const look = (n: number, io: Io | null): Look => ({
			up: n * MIN,
			disks: { sda: [0, 100 * n] },
			groups: { "user.slice": { io } },
		});
		const { intervals } = run([
			look(1, { sda: [0, 1000] }),
			look(2, null),
			look(3, { sda: [0, 1040] }),
		]);
		expect(app(intervals, "user.slice").write).toBe(40);
	});

	test("an encrypted write is counted on the dm-crypt line, a read on the drive only", () => {
		const look = (n: number): Look => ({
			up: n * MIN,
			disks: { sda: [100 * n, 205 * n] },
			groups: {
				"user.slice": {
					io: { sda: [100 * n, 0], "dm-0": [100 * n, 200 * n] },
				},
			},
		});
		const { intervals } = run([look(1), look(2)]);
		expect(app(intervals, "user.slice")).toEqual({ read: 100, write: 200 });
		expect(system(intervals)).toEqual({ read: 0, write: 5 });
	});
});
