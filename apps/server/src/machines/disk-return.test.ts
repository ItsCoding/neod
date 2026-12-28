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
	for (const look of looks) last = it.look([vm(look)]).map((m) => m.name);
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
		it.look([vm()]);
		expect(it.look([vm({ ready: true })])).toHaveLength(1);
		// busy: named again until it was tried
		expect(it.look([vm({ ready: true })])).toHaveLength(1);
		it.started("id-1");
		expect(it.look([vm({ ready: true })])).toEqual([]);
		it.look([vm({ ...RUNS, ready: true })]);
		it.look([vm()]);
		it.look([]);
		expect(it.look([vm({ ready: true })])).toEqual([]);
	});
});
