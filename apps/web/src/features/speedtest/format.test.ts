import { describe, expect, it } from "vitest";
import {
	asnText,
	clockText,
	distanceKm,
	formatBytes,
	formatInterval,
	formatLoss,
	formatMbps,
	formatMs,
	percentile,
} from "./format";

describe("speed test words", () => {
	it("bandwidth: three digits above 100, one decimal below, a dash without a value", () => {
		expect(formatMbps(143e6)).toBe("143 Mbps");
		expect(formatMbps(143.4e6)).toBe("143 Mbps");
		expect(formatMbps(24.5e6)).toBe("24.5 Mbps");
		expect(formatMbps(25e6)).toBe("25 Mbps");
		expect(formatMbps(0.8e6)).toBe("0.8 Mbps");
		expect(formatMbps(99.97e6)).toBe("100 Mbps");
		expect(formatMbps(null)).toBe("—");
		expect(formatMbps(undefined)).toBe("—");
	});

	it("latency", () => {
		expect(formatMs(37.7)).toBe("37.7 ms");
		expect(formatMs(209)).toBe("209 ms");
		expect(formatMs(209.4)).toBe("209 ms");
		expect(formatMs(20)).toBe("20 ms");
		expect(formatMs(0)).toBe("0 ms");
		expect(formatMs(null)).toBe("—");
	});

	it("packet loss", () => {
		expect(formatLoss(0)).toBe("0 %");
		expect(formatLoss(0.015)).toBe("1.5 %");
		expect(formatLoss(1)).toBe("100 %");
		expect(formatLoss(null)).toBe("—");
	});

	it("bytes", () => {
		expect(formatBytes(200e6)).toBe("200 MB");
		expect(formatBytes(24e9)).toBe("24 GB");
		expect(formatBytes(1.5e9)).toBe("1.5 GB");
		expect(formatBytes(812)).toBe("812 B");
		expect(formatBytes(null)).toBe("—");
	});

	it("intervals", () => {
		expect(formatInterval(360)).toBe("every 6 hours");
		expect(formatInterval(15)).toBe("every 15 minutes");
		expect(formatInterval(2880)).toBe("every 2 days");
		expect(formatInterval(60)).toBe("every hour");
		expect(formatInterval(1440)).toBe("every day");
		expect(formatInterval(90)).toBe("every 90 minutes");
		expect(formatInterval(null)).toBe("Off");
	});

	it("distance between Cologne and Frankfurt is about 151 km", () => {
		expect(
			distanceKm({ lat: 50.94, lon: 6.96 }, { lat: 50.03, lon: 8.54 }),
		).toBe(151);
		expect(distanceKm({ lat: 1, lon: 1 }, { lat: 1, lon: 1 })).toBe(0);
	});

	it("percentile interpolates and answers null for nothing", () => {
		expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
		expect(percentile([10, 20, 30], 90)).toBe(28);
		expect(percentile([], 90)).toBeNull();
	});

	it("clock text and AS numbers", () => {
		const now = new Date(2026, 10, 30, 15, 0).getTime();
		expect(clockText(new Date(2026, 10, 30, 14, 5).getTime(), now)).toMatch(
			/14.05|2.05/,
		);
		expect(clockText(new Date(2026, 10, 29, 14, 5).getTime(), now)).toMatch(
			/29/,
		);
		expect(asnText("64500")).toBe("AS64500");
		expect(asnText("AS64500")).toBe("AS64500");
		expect(asnText(null)).toBeNull();
	});
});
