import { describe, expect, it } from "vitest";
import { formatDuration, progressText, uploadStats } from "./upload-rate";

describe("upload progress", () => {
	it("says percent at once, speed and time left after a second", () => {
		expect(uploadStats(500, 2000, 0, 500)).toEqual({
			percent: 25,
			speed: null,
			etaSeconds: null,
		});
		// 1 MB in 2 s is 500 kB/s: 3 MB left take 6 s
		expect(uploadStats(1_000_000, 4_000_000, 0, 2000)).toEqual({
			percent: 25,
			speed: 500_000,
			etaSeconds: 6,
		});
	});

	it("never goes over 100 % and copes with an empty file", () => {
		expect(uploadStats(5, 2, 0, 5000).percent).toBe(100);
		expect(uploadStats(0, 0, 0, 5000)).toEqual({
			percent: 0,
			speed: null,
			etaSeconds: null,
		});
	});

	it("writes durations the way a person reads them", () => {
		expect(formatDuration(0.2)).toBe("1 s");
		expect(formatDuration(45)).toBe("45 s");
		expect(formatDuration(120)).toBe("2 min");
		expect(formatDuration(3900)).toBe("1 h 5 min");
		expect(formatDuration(7200)).toBe("2 h");
	});

	it("puts it in one line with the shared byte formatter", () => {
		const stats = uploadStats(1_000_000, 4_000_000, 0, 2000);
		expect(progressText(1_000_000, 4_000_000, stats)).toBe(
			"1 MB of 4 MB · 25% · 500 kB/s · 6 s left",
		);
	});
});
