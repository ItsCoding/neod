import type { HwResult, HwRun } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { compareRuns } from "./compare.js";

const run = (id: string, result: HwResult | null): HwRun => ({
	id: id.padStart(16, "0") as HwRun["id"],
	box: "local",
	boxName: "neo-host",
	state: "succeeded",
	parts: ["cpu"],
	disk: "quick",
	startedAt: 1,
	endedAt: 2,
	verdict: "good",
	result,
	message: null,
});

const cpu = (single: number, temp: number | null): HwResult => ({
	cpu: {
		verdict: "good",
		summary: "ok",
		model: null,
		cores: 4,
		threads: 8,
		singleScore: single,
		multiScore: single * 4,
		clockStartMHz: 4000,
		clockEndMHz: 4000,
		temperatureMaxC: temp,
		throttled: false,
		hasSensors: temp !== null,
		note: "",
	},
});

describe("compareRuns", () => {
	test("higher is better for speeds, lower for temperature", () => {
		const rows = compareRuns(run("a", cpu(1000, 70)), run("b", cpu(1500, 60)));
		expect(rows.find((r) => r.key === "cpu.single")).toMatchObject({
			a: 1000,
			b: 1500,
			better: "b",
		});
		expect(rows.find((r) => r.key === "cpu.temperature")).toMatchObject({
			better: "b",
		});
	});

	test("within five percent is the same", () => {
		const rows = compareRuns(run("a", cpu(1000, 70)), run("b", cpu(1040, 70)));
		expect(rows.find((r) => r.key === "cpu.single")?.better).toBe("same");
		expect(rows.find((r) => r.key === "cpu.temperature")?.better).toBe("same");
	});

	test("a figure only one side has is shown with no verdict; none on either side is left out", () => {
		const rows = compareRuns(
			run("a", cpu(1000, null)),
			run("b", cpu(1000, 66)),
		);
		expect(rows.find((r) => r.key === "cpu.temperature")).toMatchObject({
			a: null,
			b: 66,
			better: null,
		});
		expect(rows.some((r) => r.key.startsWith("disk."))).toBe(false);
		expect(rows.some((r) => r.key.startsWith("network."))).toBe(false);
	});

	test("a run with no result compares as empty", () => {
		expect(compareRuns(run("a", null), run("b", null))).toEqual([]);
		const rows = compareRuns(run("a", null), run("b", cpu(10, 50)));
		expect(rows.find((r) => r.key === "cpu.single")).toMatchObject({
			a: null,
			b: 10,
			better: null,
		});
	});

	test("two zeros are the same, not a division by zero", () => {
		const rows = compareRuns(run("a", cpu(0, 50)), run("b", cpu(0, 50)));
		expect(rows.find((r) => r.key === "cpu.single")?.better).toBe("same");
	});
});
