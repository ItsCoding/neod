import type { DriveReading } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	type DriveBefore,
	driveTotal,
	judgeDrive,
	unitOf,
	WRITE_UNITS,
} from "./rules.js";
import { emptyReading } from "./smart-json.js";

const MIB32 = 32 * 2 ** 20;
const WRAP = 2 ** 32 * 512;

describe("total written", () => {
	test("a defined counter or a raw one with a known unit; a raw one alone without unit is not told", () => {
		expect(driveTotal(null, null)).toBeNull();
		expect(driveTotal({ bytes: 500, raw: null }, null)).toBe(500);
		expect(driveTotal({ bytes: null, raw: 500 }, null)).toBeNull();
		expect(driveTotal({ bytes: null, raw: 500 }, MIB32)).toBe(500 * MIB32);
		expect(driveTotal({ bytes: null, raw: 2 ** 40 }, 2 ** 30)).toBeNull();
	});

	test("counters that agree are not touched, whatever the unit", () => {
		const bytes = 700e9;
		for (const unit of WRITE_UNITS) {
			const written = { bytes, raw: Math.floor(bytes / unit) };
			expect(driveTotal(written, null), String(unit)).toBe(bytes);
			expect(driveTotal(written, unit), String(unit)).toBe(bytes);
		}
	});

	test("a wrapped device statistics counter is seen with a known unit, and with a fine one before it is known", () => {
		for (const unit of [2 ** 20, MIB32, 2 ** 30, 1e9]) {
			const raw = Math.floor((3 * WRAP + 100e9) / unit);
			const total = raw * unit;
			const written = { bytes: total % WRAP, raw };
			expect(driveTotal(written, unit), String(unit)).toBe(total);
			expect(driveTotal(written, null), String(unit)).toBe(
				unit <= MIB32 ? total : total % WRAP,
			);
		}
		// just short of the next wrap, the counter read a moment later has started over
		const edge = Math.floor((2 * WRAP - MIB32 / 2) / MIB32);
		expect(driveTotal({ bytes: 4096, raw: edge }, null)).toBe(edge * MIB32);
	});

	test("a chance fit of a coarse unit is not taken while the unit is unknown", () => {
		// 2047 steps of 1 GiB are one step short of a wrap, so a small counter fits them
		const written = { bytes: 4096, raw: 2047 };
		expect(driveTotal(written, null)).toBe(4096);
	});

	test("an attribute that counts something else leaves the device statistics", () => {
		// NAND writes: more than the host wrote, and no unit makes them the same
		expect(driveTotal({ bytes: 800e9, raw: 123_457 }, null)).toBe(800e9);
		expect(driveTotal({ bytes: 800e9, raw: 123_457 }, MIB32)).toBe(800e9);
	});

	test("two units that would both explain a wrap: no total rather than a wrong one", () => {
		// raw x 1 MiB and raw x 32 MiB are both whole wraps here
		const raw = 2 ** 22 * 5;
		expect(driveTotal({ bytes: 0, raw }, null)).toBeNull();
		expect(driveTotal({ bytes: 0, raw }, 2 ** 20)).toBe(raw * 2 ** 20);
	});
});

describe("the unit of attribute 241 from neod's own count", () => {
	test("32 MiB steps at 200 GB a day", () => {
		const first = unitOf(null, { raw: 346_260, own: 0 });
		expect(first).toEqual({ unit: null, anchor: { raw: 346_260, own: 0 } });
		// six hours later: 50 GB
		const own = 50e9;
		const later = unitOf(first.anchor, {
			raw: 346_260 + Math.floor(own / MIB32),
			own,
		});
		expect(later).toEqual({ unit: MIB32, anchor: null });
	});

	test.each(WRITE_UNITS)("finds %i", (unit) => {
		const own = Math.max(10e9, unit * 100);
		const found = unitOf(
			{ raw: 1000, own: 5 },
			{
				raw: 1000 + Math.round(own / unit),
				own: own + 5,
			},
		);
		expect(found.unit).toBe(unit);
	});

	test("an idle drive keeps its starting point", () => {
		const anchor = { raw: 500, own: 1e9 };
		expect(unitOf(anchor, { raw: 500, own: 1e9 })).toEqual({
			unit: null,
			anchor,
		});
		// 100 steps but less than 10 GB, and 10 GB but less than 100 steps
		expect(unitOf(anchor, { raw: 900, own: 9e9 }).anchor).toBe(anchor);
		expect(unitOf(anchor, { raw: 599, own: 200e9 }).anchor).toBe(anchor);
	});

	test("steps that fit no unit move the starting point and are tried again", () => {
		const now = { raw: 10_000_500, own: 41e9 };
		expect(unitOf({ raw: 500, own: 0 }, now)).toEqual({
			unit: null,
			anchor: now,
		});
	});

	test("a counter that went back starts again", () => {
		const now = { raw: 10, own: 50e9 };
		expect(unitOf({ raw: 500, own: 0 }, now).anchor).toBe(now);
		expect(unitOf({ raw: 0, own: 60e9 }, now).anchor).toBe(now);
	});
});

const ata = (over: Partial<DriveReading> = {}): DriveReading => ({
	...emptyReading(1, "ok"),
	rotational: false,
	passed: true,
	reallocated: 0,
	pending: 0,
	uncorrectable: 0,
	reportedUncorrectable: null,
	crcErrors: 0,
	temperatureC: 40,
	...over,
});
const nvme = (over: Partial<DriveReading> = {}): DriveReading => ({
	...emptyReading(1, "ok"),
	rotational: false,
	passed: true,
	mediaErrors: 0,
	criticalWarning: 0,
	sparePercent: 100,
	spareLimit: 10,
	wearPercent: 4,
	temperatureC: 40,
	...over,
});
const before: DriveBefore = { badSectors: 0, crcErrors: 0, hot: false };
const judge = (r: DriveReading, was: Partial<DriveBefore> = {}) =>
	judgeDrive(r, { ...before, ...was });

describe("the table of the judgement", () => {
	test("nothing wrong", () => {
		for (const r of [ata(), nvme()])
			expect(judge(r)).toEqual({
				health: "healthy",
				text: "No problems found.",
			});
	});

	test.each<[string, DriveReading]>([
		["the drive says so", ata({ passed: false })],
		["the drive says so (NVMe)", nvme({ passed: false })],
		["an attribute below its limit now", ata({ failedNow: true })],
		["100 bad sectors", ata({ reallocated: 90, pending: 9, uncorrectable: 1 })],
		["spare below its limit", nvme({ passed: false, criticalWarning: 0x01 })],
		["reliability degraded", nvme({ criticalWarning: 0x04 })],
		["read only", nvme({ criticalWarning: 0x08 })],
		["power-loss backup failed", nvme({ criticalWarning: 0x10 })],
	])("failing: %s", (_name, reading) => {
		const judgement = judge(reading);
		expect(judgement.health).toBe("failing");
		expect(judgement.text).toMatch(
			/^This drive is failing: .+\. Copy what you need off it now and replace it\.$/,
		);
	});

	test("the sentence of the mock", () => {
		expect(
			judge(nvme({ passed: false, criticalWarning: 1, mediaErrors: 152 })).text,
		).toBe(
			"This drive is failing: 152 reads or writes went wrong and its spare space is nearly gone. Copy what you need off it now and replace it.",
		);
	});

	test.each<[string, DriveReading, Partial<DriveBefore>, string]>([
		["a reallocated sector", ata({ reallocated: 1 }), {}, "1 sector could"],
		["99 bad sectors", ata({ pending: 99 }), {}, "99 sectors could"],
		[
			"grew in a week",
			ata({ reallocated: 8 }),
			{ badSectors: 3 },
			"(5 more than a week ago)",
		],
		[
			"reads that failed for good",
			ata({ reportedUncorrectable: 3 }),
			{},
			"failed for good",
		],
		["90 % worn", ata({ wearPercent: 90 }), {}, "90 % of its expected life"],
		[
			"90 % worn (NVMe)",
			nvme({ wearPercent: 90 }),
			{},
			"90 % of its expected life",
		],
		[
			"spare running low",
			nvme({ sparePercent: 20 }),
			{},
			"spare space is running low",
		],
		["media errors", nvme({ mediaErrors: 2 }), {}, "2 reads or writes"],
		[
			"a failed self-test",
			ata({ selfTest: { passed: false, atHours: 4 } }),
			{},
			"self-test failed",
		],
		[
			"cable errors that grew",
			ata({ crcErrors: 3 }),
			{ crcErrors: 1 },
			"cable or connection",
		],
		[
			"a hot hard disk",
			ata({ rotational: true, temperatureC: 55 }),
			{ hot: true },
			"too warm (55 °C)",
		],
		["a hot SSD", ata({ temperatureC: 70 }), { hot: true }, "too warm (70 °C)"],
		[
			"a hot NVMe",
			nvme({ temperatureC: 75 }),
			{ hot: true },
			"too warm (75 °C)",
		],
		[
			"NVMe says it is warm",
			nvme({ passed: false, criticalWarning: 0x02 }),
			{ hot: true },
			"too warm",
		],
	])("warning: %s", (_name, reading, was, words) => {
		const judgement = judge(reading, was);
		expect(judgement.health).toBe("warning");
		expect(judgement.text).toContain(words);
	});

	test.each<[string, DriveReading, Partial<DriveBefore>]>([
		["one warm reading is not a warning", ata({ temperatureC: 80 }), {}],
		[
			"one warm NVMe reading",
			nvme({ passed: false, criticalWarning: 0x02 }),
			{},
		],
		[
			"a hard disk at 54",
			ata({ rotational: true, temperatureC: 54 }),
			{ hot: true },
		],
		["an SSD at 69", ata({ temperatureC: 69 }), { hot: true }],
		["an NVMe at 74", nvme({ temperatureC: 74 }), { hot: true }],
		["old cable errors", ata({ crcErrors: 3 }), { crcErrors: 3 }],
		[
			"cable errors never seen before",
			ata({ crcErrors: 3 }),
			{ crcErrors: null },
		],
		["89 % worn", ata({ wearPercent: 89 }), {}],
		["a passed self-test", ata({ selfTest: { passed: true, atHours: 4 } }), {}],
		["no self-test yet", ata({ selfTest: "never" }), {}],
		["spare at 21 of a limit of 10", nvme({ sparePercent: 21 }), {}],
	])("healthy: %s", (_name, reading, was) => {
		expect(judge(reading, was).health).toBe("healthy");
	});
});
