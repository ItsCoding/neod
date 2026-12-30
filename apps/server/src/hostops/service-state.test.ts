import type { OpsUnitFact } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { type AtRest, rowState } from "./service-state.js";

const NOW = 1_798_522_320_000;
const unit = (over: Partial<OpsUnitFact> = {}): OpsUnitFact => ({
	unit: "neo-caddy.service",
	load: "loaded",
	active: "active",
	sub: "running",
	result: "success",
	enabled: "enabled",
	restarts: 0,
	exitStatus: 0,
	activeSince: NOW - 60_000,
	changedAt: NOW - 60_000,
	memoryBytes: 1,
	...over,
});
const never = () => 0;
/** The state of units that should run. */
const stateOf = (...units: OpsUnitFact[]) =>
	rowState(units, NOW, never, () => "down")?.state;

describe("the word for a service", () => {
	test.each([
		["running", {}, "healthy"],
		["failed", { active: "failed", result: "exit-code" }, "down"],
		["should run and does not", { active: "inactive" }, "down"],
		["switched off", { active: "inactive", enabled: "disabled" }, "off"],
		[
			"starting",
			{ active: "activating", sub: "start", changedAt: NOW - 5000 },
			"restarting",
		],
		["starting for ever", { active: "activating", sub: "start" }, "degraded"],
		[
			"started again and again",
			{ active: "activating", sub: "auto-restart", changedAt: NOW },
			"degraded",
		],
		["stopping", { active: "deactivating" }, "restarting"],
	] as const)("%s", (_, over, state) => {
		expect(stateOf(unit(over))).toBe(state);
	});

	test("one at rest is what its feature says, and enabled says nothing", () => {
		const rests = unit({ active: "inactive", sub: "dead" });
		const says = (meaning: AtRest, over: Partial<OpsUnitFact> = {}) =>
			rowState([{ ...rests, ...over }], NOW, never, () => meaning);
		for (const meaning of ["down", "off", "healthy", "unknown"] as const)
			expect(says(meaning)?.state).toBe(meaning);
		// nobody asked the feature
		expect(rowState([rests], NOW)).toEqual({
			state: "unknown",
			detail: "It is not running, and neod cannot tell whether it should.",
		});
		// one that failed is no rest, unless it was switched off since
		const failed = { active: "failed", result: "exit-code" } as const;
		expect(says("unknown", failed)?.state).toBe("down");
		expect(says("healthy", failed)?.state).toBe("down");
		expect(says("off", failed)).toEqual({ state: "off", detail: null });
	});

	test("a unit that is not installed is no row", () => {
		expect(rowState([unit({ load: "not-found" })], NOW)).toBeNull();
		expect(rowState([], NOW)).toBeNull();
	});

	test("a service that rests behind its socket is healthy, one without its socket is not", () => {
		const socket = unit({ unit: "neo-helper.socket", sub: "listening" });
		const resting = unit({
			unit: "neo-helper.service",
			active: "inactive",
			sub: "dead",
			enabled: "enabled",
		});
		expect(stateOf(socket, resting)).toBe("healthy");
		expect(stateOf({ ...socket, active: "inactive" }, resting)).toBe("down");
		// started without its socket, it answers all the same
		expect(
			stateOf(
				{ ...socket, active: "inactive" },
				{ ...resting, active: "active" },
			),
		).toBe("healthy");
		// another service of the same row
		expect(stateOf(socket, { ...resting, unit: "neo-x.service" })).toBe("down");
		// it failed: that is no rest
		expect(stateOf(socket, { ...resting, active: "failed" })).toBe("down");
	});

	test("the worst unit counts, one that is switched off does not", () => {
		const off = unit({ active: "inactive", enabled: "disabled" });
		expect(stateOf(unit(), off)).toBe("healthy");
		expect(stateOf(off, off)).toBe("off");
		expect(stateOf(unit(), unit({ active: "failed" }))).toBe("down");
	});

	test("three restarts within an hour, and what a failure says", () => {
		expect(rowState([unit()], NOW, () => 2)?.state).toBe("healthy");
		expect(rowState([unit()], NOW, () => 3)).toEqual({
			state: "degraded",
			detail: expect.stringMatching(/restarted 3 times/),
		});
		expect(
			rowState(
				[unit({ active: "failed", result: "exit-code", exitStatus: 203 })],
				NOW,
			)?.detail,
		).toBe("It ended with exit code 203.");
	});
});
