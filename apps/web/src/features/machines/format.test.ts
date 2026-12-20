import { describe, expect, it } from "vitest";
import {
	formatBytes,
	formatMemoryMiB,
	formatMemorySlider,
	formatUptime,
	opLabel,
	stateKind,
	stateLabel,
} from "./format";

const GIB = 1e9;
const MIB = 1e6;

describe("formatBytes", () => {
	it("prints zero and small values plainly", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(512 * MIB)).toBe("512 MB");
	});

	it("uses GB with one decimal under 10 and whole numbers above", () => {
		expect(formatBytes(8 * GIB)).toBe("8 GB");
		expect(formatBytes(1.5 * GIB)).toBe("1.5 GB");
		expect(formatBytes(100 * GIB)).toBe("100 GB");
	});

	it("formats MiB memory values", () => {
		expect(formatMemoryMiB(12288)).toBe("13 GB");
		expect(formatMemoryMiB(6144)).toBe("6.4 GB");
	});
});

describe("formatUptime", () => {
	const start = Date.UTC(2026, 9, 30, 10, 0, 0);

	it("is null for a machine that is not running", () => {
		expect(formatUptime(null, start)).toBeNull();
	});

	it("reads minutes, hours and days", () => {
		expect(formatUptime(start, start + 30_000)).toBe("just now");
		expect(formatUptime(start, start + 42 * 60_000)).toBe("42 min");
		expect(formatUptime(start, start + (3 * 60 + 5) * 60_000)).toBe(
			"3 h 5 min",
		);
		expect(formatUptime(start, start + (2 * 24 + 4) * 3_600_000)).toBe(
			"2 d 4 h",
		);
	});
});

describe("state and operation labels", () => {
	it("maps states to labels and status kinds", () => {
		expect(stateLabel("running")).toBe("Running");
		expect(stateKind("running")).toBe("running");
		expect(stateKind("paused")).toBe("warn");
		expect(stateKind("crashed")).toBe("error");
	});

	it("names the running operation", () => {
		expect(opLabel("start")).toBe("Starting");
		expect(opLabel("forceOff")).toBe("Forcing off");
	});
});

describe("formatMemorySlider", () => {
	it("reads decimal GB with one decimal", () => {
		expect(formatMemorySlider(1)).toBe("1.1 GB");
		expect(formatMemorySlider(4)).toBe("4.3 GB");
		expect(formatMemorySlider(16)).toBe("17.2 GB");
	});

	it("never shows the same readout for neighbouring 0.25 GiB steps", () => {
		const seen = new Set<string>();
		for (let step = 4; step <= 4 * 512; step += 1)
			seen.add(formatMemorySlider(step / 4));
		expect(seen.size).toBe(4 * 512 - 4 + 1);
	});
});
