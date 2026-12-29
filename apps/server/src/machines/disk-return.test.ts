import { describe, expect, test } from "vitest";
import { DiskReturn, type OnDataDisk } from "./disk-return.js";

// Which machines run again by themselves when their data disk is back.

const vm = (over: Partial<OnDataDisk> = {}): OnDataDisk => ({
	id: "id-1",
	name: "vm-1",
	state: "stopped",
	autostart: true,
	offReason: "failed",
	ready: false,
	...over,
});
const RUNS = { state: "running", offReason: undefined } as const;
const OFF = { state: "stopped", offReason: undefined } as const;

/** One look after another; the names the last one starts. */
const after = (...looks: Partial<OnDataDisk>[]): string[] => {
	const it = new DiskReturn();
	let last: string[] = [];
	for (const look of looks) last = it.look([vm(look)], 0).map((m) => m.name);
	return last;
};

describe("starts when its disk is back", () => {
	test.each<[string, Partial<OnDataDisk>[]]>([
		["the host could not start it without the disk", [{}, { ready: true }]],
		["it was away for many looks", [{}, {}, {}, { ready: true }]],
		[
			"it ran, and crashed when the disk went away",
			[
				{ ...RUNS, ready: true },
				{ offReason: "crashed" },
				{ offReason: "crashed", ready: true },
			],
		],
		[
			"it crashed some time after the disk went away",
			[
				{ ...RUNS, state: "paused" },
				{ offReason: "crashed" },
				{ offReason: "crashed", ready: true },
			],
		],
	])("%s", (_what, looks) => {
		expect(after(...looks)).toEqual(["vm-1"]);
	});
});

describe("stays off", () => {
	test.each<[string, Partial<OnDataDisk>[]]>([
		[
			"the owner turned it off, before or while the disk was away",
			[RUNS, OFF, { ...OFF, ready: true }],
		],
		["nobody knows why it is off", [OFF, { ...OFF, ready: true }]],
		[
			"it does not start with the host",
			[{ autostart: false }, { autostart: false, ready: true }],
		],
		[
			"its start had failed while the disk was there",
			[{ ready: true }, {}, { ready: true }],
		],
		[
			"it had crashed before neod looked",
			[{ offReason: "crashed" }, { offReason: "crashed", ready: true }],
		],
		["its disk was never away", [{ ready: true }, { ready: true }]],
		[
			"it was started and turned off again meanwhile",
			[{}, RUNS, OFF, { ...OFF, ready: true }],
		],
		[
			"the owner took it out of the start with the host meanwhile",
			[{}, { autostart: false }, { ready: true }],
		],
	])("%s", (_what, looks) => {
		expect(after(...looks)).toEqual([]);
	});

	test("after one try, and when it was removed in between", () => {
		const it = new DiskReturn();
		it.look([vm()], 0);
		expect(it.look([vm({ ready: true })], 0)).toHaveLength(1);
		it.started("id-1");
		expect(it.look([vm({ ready: true })], 0)).toEqual([]);
		it.look([vm({ ...RUNS, ready: true })], 0);
		it.look([vm()], 0);
		it.look([], 0);
		expect(it.look([vm({ ready: true })], 0)).toEqual([]);
	});

	test("a machine neod left off on purpose, until it ran again", () => {
		const it = new DiskReturn();
		it.look([vm()], 0);
		it.leaveOff("id-1");
		expect(it.look([vm({ ready: true })], 0)).toEqual([]);
		it.look([], 0);
		it.look([vm()], 0);
		expect(it.look([vm({ ready: true })], 0)).toEqual([]);
		it.look([vm({ ...RUNS, ready: true })], 0);
		it.look([vm()], 0);
		expect(it.look([vm({ ready: true })], 0)).toHaveLength(1);
	});
});

describe("a start that is refused", () => {
	const S = 1000;
	test("is asked for again after growing pauses, and its reason is new once", () => {
		const it = new DiskReturn();
		it.look([vm()], 0);
		const at: number[] = [];
		const news: boolean[] = [];
		for (let now = 0; now <= 4 * 3600 * S; now += 30 * S)
			for (const m of it.look([vm({ ready: true })], now)) {
				at.push(now / S);
				news.push(it.refused(m.id, "busy", now));
			}
		expect(at.slice(0, 5)).toEqual([0, 30, 90, 210, 450]);
		// never more than an hour apart
		expect((at.at(-1) ?? 0) - (at.at(-2) ?? 0)).toBe(3600);
		expect(news.filter(Boolean)).toHaveLength(1);
		expect(it.refused("id-1", "being moved", 0)).toBe(true);
	});

	test("starts over when the disk went away once more", () => {
		const it = new DiskReturn();
		it.look([vm()], 0);
		for (let i = 0; i < 5; i++) it.refused("id-1", "busy", 0);
		expect(it.look([vm({ ready: true })], 60 * S)).toEqual([]);
		it.look([vm()], 60 * S);
		expect(it.look([vm({ ready: true })], 61 * S)).toHaveLength(1);
	});
});
