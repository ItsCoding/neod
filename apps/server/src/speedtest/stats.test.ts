import type { BandwidthPoint } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { SEQUENCE } from "./sequence.js";
import {
	aimScores,
	finishedDirection,
	jitter,
	median,
	nextRunAt,
	parseMeta,
	parseServerTiming,
	percentile,
	reduceBandwidth,
	serverTimeMs,
} from "./stats.js";

const point = (
	dir: "down" | "up",
	durationMs: number,
	bps = 1e6,
): BandwidthPoint => ({ dir, bytes: 1e5, bps, durationMs, serverMs: 0, at: 0 });

describe("median and percentile (Cloudflare's linear interpolation)", () => {
	test("median of odd, even, empty and single lists", () => {
		expect(median([3, 1, 2])).toBe(2);
		expect(median([4, 1, 3, 2])).toBe(2.5);
		expect(median([])).toBeNull();
		expect(median([7])).toBe(7);
	});

	test("percentile 90 of 1..10 interpolates between the 9th and 10th value", () => {
		const xs = Array.from({ length: 10 }, (_, i) => i + 1);
		expect(percentile(xs, 90)).toBeCloseTo(9.1, 10);
		expect(percentile(xs, 0)).toBe(1);
		expect(percentile(xs, 100)).toBe(10);
		expect(percentile([5], 90)).toBe(5);
		expect(percentile([], 90)).toBeNull();
	});

	test("the input is not reordered", () => {
		const xs = [3, 1, 2];
		median(xs);
		expect(xs).toEqual([3, 1, 2]);
	});
});

describe("jitter", () => {
	test("mean absolute difference of consecutive values", () => {
		expect(jitter([10, 20, 10])).toBe(10);
		expect(jitter([10, 10])).toBe(0);
	});
	test("null under two values", () => {
		expect(jitter([5])).toBeNull();
		expect(jitter([])).toBeNull();
	});
});

describe("server time", () => {
	test("parseServerTiming keeps the entries that have a duration", () => {
		const map = parseServerTiming([
			"cfSpeedEdge;dur=4, cfSpeedWorker;dur=26",
			'cfL4;desc="?proto=TCP&rtt=53721"',
		]);
		expect([...map.entries()]).toEqual([
			["cfSpeedEdge", 4],
			["cfSpeedWorker", 26],
		]);
	});

	test("a quoted description with a comma does not split an entry", () => {
		const map = parseServerTiming(['a;desc="x, y";dur=3, cfSpeedEdge;dur=2.5']);
		expect(map.get("a")).toBe(3);
		expect(map.get("cfSpeedEdge")).toBe(2.5);
	});

	test("serverTimeMs sums the cfSpeed entries", () => {
		const map = parseServerTiming(["cfSpeedEdge;dur=4, cfSpeedWorker;dur=26"]);
		expect(serverTimeMs(map)).toBe(30);
	});

	test("cfReqDur wins over the cfSpeed entries", () => {
		const map = parseServerTiming([
			"cfReqDur;dur=12.5, cfSpeedEdge;dur=4, cfSpeedWorker;dur=26",
		]);
		expect(serverTimeMs(map)).toBe(12.5);
	});

	test("absent, or not above 0.01 ms, counts as 0", () => {
		expect(serverTimeMs(new Map())).toBe(0);
		expect(serverTimeMs(parseServerTiming(["cfSpeedEdge;dur=0.005"]))).toBe(0);
		expect(serverTimeMs(parseServerTiming(["cfL4;desc=x"]))).toBe(0);
	});
});

describe("parseMeta", () => {
	test("a typical header set of the speed test endpoint", () => {
		const headers = new Headers({
			"cf-meta-ip": "203.0.113.42",
			colo: "FRA",
			city: "Cologne",
			country: "DE",
			asn: "64500",
			latitude: "50.93753",
			longitude: "6.96028",
		});
		expect(parseMeta(headers)).toEqual({
			colo: "FRA",
			city: "Cologne",
			country: "DE",
			asn: "64500",
			publicIp: "203.0.113.42",
			clientLat: 50.93753,
			clientLon: 6.96028,
			ipVersion: 4,
		});
	});

	test("an IPv6 address means ip version 6", () => {
		expect(
			parseMeta(new Headers({ "cf-meta-ip": "2001:db8:1::1" })).ipVersion,
		).toBe(6);
	});

	test("no headers: everything null", () => {
		expect(parseMeta(new Headers())).toEqual({
			colo: null,
			city: null,
			country: null,
			asn: null,
			publicIp: null,
			clientLat: null,
			clientLon: null,
			ipVersion: null,
		});
	});

	test("rubbish coordinates and over-long text do not get through", () => {
		const meta = parseMeta(
			new Headers({
				latitude: "north",
				longitude: "999",
				colo: "x".repeat(500),
				"cf-meta-ip": "not an ip",
			}),
		);
		expect(meta.clientLat).toBeNull();
		expect(meta.clientLon).toBeNull();
		expect(meta.colo).toBeNull();
		expect(meta.publicIp).toBeNull();
		expect(meta.ipVersion).toBeNull();
	});
});

describe("bandwidth reduction and the finish rule", () => {
	test("reduceBandwidth is the 90th percentile of the counted points of one direction", () => {
		const points = [
			point("down", 100, 10),
			point("down", 100, 20),
			point("down", 100, 30),
			point("down", 5, 1000), // under 10 ms: not counted
			point("up", 100, 999), // the other direction
		];
		expect(reduceBandwidth(points, "down")).toBeCloseTo(28, 10);
		expect(reduceBandwidth(points, "up")).toBe(999);
	});

	test("a point of exactly 10 ms counts", () => {
		expect(reduceBandwidth([point("down", 10, 42)], "down")).toBe(42);
	});

	test("empty, or nothing counted: null", () => {
		expect(reduceBandwidth([], "down")).toBeNull();
		expect(reduceBandwidth([point("down", 9, 1)], "down")).toBeNull();
	});

	test("finishedDirection needs the shortest request of the set over 1000 ms", () => {
		expect(finishedDirection([point("down", 1001)], "down")).toBe(true);
		expect(finishedDirection([point("down", 1000)], "down")).toBe(false);
		expect(
			finishedDirection([point("down", 1400), point("down", 1200)], "down"),
		).toBe(true);
		// one quick request in the set keeps the direction going
		expect(
			finishedDirection([point("down", 1400), point("down", 900)], "down"),
		).toBe(false);
		expect(finishedDirection([point("down", 1500)], "up")).toBe(false);
		expect(finishedDirection([], "down")).toBe(false);
	});
});

describe("AIM scores (thresholds of cloudflare/speedtest)", () => {
	const base = {
		downBps: 120e6,
		upBps: 20e6,
		latencyMs: 15,
		loadedLatencyMs: 30,
		jitterMs: 5,
		loss: 0,
	};

	test("streaming just reaches great at 60 points and just misses it at 55", () => {
		// latency 15 ms: 10, loss 0: 10, download >= 100 Mbps: 30, increase 15 ms: 10 -> 60
		expect(aimScores(base).streaming).toBe(5);
		// increase 20 ms: 5 points -> 55 -> good
		expect(aimScores({ ...base, loadedLatencyMs: 35 }).streaming).toBe(4);
	});

	test("download steps at 1, 10, 50 and 100 Mbps", () => {
		// the other inputs give 10 + 10 + 10 = 30 points
		const at = (downBps: number) => aimScores({ ...base, downBps }).streaming;
		expect(at(100e6)).toBe(5); // 60
		expect(at(99.9e6)).toBe(4); // 50
		expect(at(50e6)).toBe(4); // 50
		expect(at(49e6)).toBe(4); // 40
		expect(at(10e6)).toBe(4); // 40
		expect(at(9.9e6)).toBe(3); // 35
		expect(at(1e6)).toBe(3); // 35
		expect(at(0.5e6)).toBe(3); // 30
	});

	test("gaming boundaries at 5, 15, 25 and 30 points", () => {
		const gaming = (latencyMs: number, loss: number, loadedLatencyMs: number) =>
			aimScores({ ...base, latencyMs, loss, loadedLatencyMs }).gaming;
		// latency 30 ms: 5, loss 0: 10, increase 60 ms: 0 -> 15 average
		expect(gaming(30, 0, 90)).toBe(3);
		// loss 2 %: 5 -> 10 -> poor
		expect(gaming(30, 0.02, 90)).toBe(2);
		// latency 40: 5, loss 0: 10, increase 5: 20 -> 35 -> great
		expect(gaming(40, 0, 45)).toBe(5);
		// latency 120: -10, loss 0: 10, increase 100: -10 -> clamped to 0 -> bad
		expect(gaming(120, 0, 220)).toBe(1);
		// everything bad is bad: latency 600 ms -20, loss 60 % -20, increase 600 ms -20 -> clamped to 0 points
		expect(gaming(600, 0.6, 1200)).toBe(1);
	});

	test("rtc needs jitter; without it rtc is 0 and the others stay", () => {
		const s = aimScores({ ...base, jitterMs: null });
		expect(s.rtc).toBe(0);
		expect(s.streaming).toBe(5);
		expect(s.gaming).toBe(5);
		// latency 15: 10, jitter 5 ms: 10, loss 0: 10, increase 15 ms: 10 -> 40 -> great
		expect(aimScores(base).rtc).toBe(5);
		expect(aimScores({ ...base, jitterMs: 25 }).rtc).toBe(4); // 10 + 0 + 10 + 10 = 30 -> good
	});

	test("an unmeasured loss counts as 0 points, a missing latency scores nothing", () => {
		// 10 + 0 + 30 + 10 = 50 -> good
		expect(aimScores({ ...base, loss: null }).streaming).toBe(4);
		expect(aimScores({ ...base, latencyMs: null })).toEqual({
			streaming: 0,
			gaming: 0,
			rtc: 0,
		});
	});

	test("without loaded latency nothing can be scored", () => {
		expect(aimScores({ ...base, loadedLatencyMs: null })).toEqual({
			streaming: 0,
			gaming: 0,
			rtc: 0,
		});
	});

	test("loaded latency below idle gives a negative increase, which scores like no increase", () => {
		expect(aimScores({ ...base, loadedLatencyMs: 10 }).streaming).toBe(5);
	});
});

describe("data estimate and schedule", () => {
	test("nextRunAt", () => {
		expect(nextRunAt(null, 360, 1000)).toBe(1000);
		expect(nextRunAt(5, null, 1000)).toBeNull();
		expect(nextRunAt(null, null, 1000)).toBeNull();
		expect(nextRunAt(5, 360, 1000)).toBe(5 + 21_600_000);
	});
});

describe("SEQUENCE", () => {
	test("is Cloudflare's default order with its counts", () => {
		expect(SEQUENCE.map((s) => `${s.dir}:${s.bytes}x${s.count}`)).toEqual([
			"down:100000x1",
			"down:100000x9",
			"down:1000000x8",
			"up:100000x8",
			"up:1000000x6",
			"down:10000000x6",
			"up:10000000x4",
			"down:25000000x4",
			"up:25000000x4",
			"down:100000000x3",
			"up:50000000x3",
			"down:250000000x2",
		]);
		expect(SEQUENCE[0]?.bypassMinDuration).toBe(true);
		expect(SEQUENCE.filter((s) => s.bypassMinDuration)).toHaveLength(1);
	});
});
