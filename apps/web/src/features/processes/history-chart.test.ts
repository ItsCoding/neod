import "@/test/locale-en-gb";
import { describe, expect, it } from "vitest";
import {
	axisLabel,
	axisMax,
	chartBars,
	chartShares,
	timeLabels,
} from "./history-chart";
import { barShare, historyBar } from "./history-fixtures";

const MB = 1_000_000;
const utc = (day: number, hour: number, minute = 0) =>
	Date.UTC(2026, 11, day, hour, minute);
const bar = (over: Parameters<typeof historyBar>[2] = {}) =>
	historyBar(utc(23, 3), 5, over);
const one = (
	over: Parameters<typeof historyBar>[2],
	unit: "data" | "requests" = "data",
) => chartBars([bar(over)], unit)[0] as ReturnType<typeof chartBars>[number];

describe("what a bar shows", () => {
	it("is a rate over the time that was seen, never over the whole bar", () => {
		const shown = one({
			recordedSeconds: 200,
			shareSeconds: 200,
			diskBytes: 400 * MB,
			shares: [
				barShare("media", {
					namedBytes: 200 * MB,
					unnamedBytes: 100 * MB,
					unknownBytes: 50 * MB,
				}),
			],
		});
		expect(shown.gap).toBe(false);
		expect(shown.disk).toBe(2 * MB);
		expect(shown.shares).toEqual([
			{ share: "media", named: MB, unnamed: 0.5 * MB, unknown: 0.25 * MB },
		]);
	});

	it("counts requests per minute, and draws no disk line for them", () => {
		const shown = one(
			{
				diskBytes: 300 * MB,
				shares: [
					barShare("media", {
						namedRequests: 500,
						unnamedRequests: 250,
						unknownRequests: 5,
					}),
				],
			},
			"requests",
		);
		expect(shown.shares).toEqual([
			{ share: "media", named: 100, unnamed: 50, unknown: 1 },
		]);
		expect(shown.disk).toBeNull();
	});

	it.each([
		["nothing recorded", 0, true],
		["more than half unrecorded", 149, true],
		["half recorded", 150, false],
		["all of it", 300, false],
	])("%s: a gap %s", (_name, seconds, gap) => {
		const shown = one({ recordedSeconds: seconds, shareSeconds: seconds });
		expect(shown.gap).toBe(gap);
		expect(shown.disk === null).toBe(gap);
	});

	it.each([
		["all of it", {}, false],
		["a minute of it not recorded", { recordedMinutes: 4 }, true],
		["counters read in part of it", { shareSeconds: 240 }, true],
		["programs seen in part of it", { processSeconds: 240 }, true],
		["not every process looked at", { partialMinutes: 1 }, true],
		["a gap says so itself", { recordedMinutes: 0, shareSeconds: 0 }, false],
	])("%s: seen only in part %s", (_name, over, part) => {
		expect(one(over).seenInPart).toBe(part);
	});

	it("is a gap for the NAS when the share counters could not be read, with the disk still known", () => {
		const shown = one({ shareSeconds: 0, diskBytes: 300 * MB });
		expect(shown.gap).toBe(true);
		expect(shown.shares).toEqual([]);
		expect(shown.disk).toBe(MB);
	});

	it("measures a short last bar by its own length", () => {
		const short = chartBars(
			[historyBar(utc(23, 3), 2, { recordedSeconds: 70, shareSeconds: 70 })],
			"data",
		)[0];
		expect(short?.gap).toBe(false);
	});
});

describe("the axis", () => {
	it("has a round top over the highest stack or the disk, at least 1 MB/s", () => {
		const bars = (bytes: number, disk = 0) =>
			chartBars(
				[
					bar({
						diskBytes: disk * 300,
						shares: [
							barShare("a", { namedBytes: bytes * 300 }),
							barShare("b", { unnamedBytes: bytes * 300 }),
						],
					}),
				],
				"data",
			);
		expect(axisMax(bars(0), "data")).toBe(MB);
		expect(axisMax(bars(6 * MB), "data")).toBe(20 * MB);
		expect(axisMax(bars(MB, 7 * MB), "data")).toBe(8 * MB);
		expect(axisMax([], "requests")).toBe(10);
	});

	it("labels in MB, or in thousands of requests", () => {
		expect(axisLabel(10 * MB, "data")).toBe("10");
		expect(axisLabel(0.5 * MB, "data")).toBe("0.5");
		expect(axisLabel(30_000, "requests")).toBe("30k");
		expect(axisLabel(50, "requests")).toBe("50");
	});

	const bars = (from: number, step: number, count: number) =>
		Array.from({ length: count }, (_, i) =>
			historyBar(from + i * step * 60_000, step),
		);

	it("labels round times of the host", () => {
		const day = bars(utc(22, 14, 35), 5, 287);
		expect(timeLabels(day, "24h", false, "UTC").map((l) => l.text)).toEqual([
			"16:00",
			"20:00",
			"00:00",
			"04:00",
			"08:00",
			"12:00",
		]);
		expect(timeLabels(day, "24h", false, "Europe/Berlin")[0]?.text).toBe(
			"16:00",
		);
		expect(
			timeLabels(bars(utc(22, 15), 30, 48), "24h", true, "UTC").map(
				(l) => l.text,
			),
		).toEqual(["16:00", "00:00", "08:00"]);
		expect(
			timeLabels(bars(utc(23, 13, 30), 1, 60), "1h", false, "UTC").map(
				(l) => l.text,
			),
		).toEqual(["13:30", "13:40", "13:50", "14:00", "14:10", "14:20"]);
	});

	it("labels days over a week, every second one when narrow", () => {
		const week = bars(utc(16, 15), 180, 56);
		expect(timeLabels(week, "7d", false, "UTC").map((l) => l.text)).toEqual(
			[17, 18, 19, 20, 21, 22, 23].map((d) =>
				expect.stringContaining(`${d} Dec`),
			),
		);
		expect(timeLabels(week, "7d", true, "UTC").map((l) => l.text)).toEqual(
			[18, 20, 22].map((d) => expect.stringContaining(`${d} Dec`)),
		);
	});
});

it("stacks the shares by name, whichever was busiest in a bar", () => {
	expect(
		chartShares([
			bar({ shares: [barShare("photos"), barShare("backups")] }),
			bar({ shares: [barShare("media")] }),
		]),
	).toEqual(["backups", "media", "photos"]);
});
