import { describe, expect, test } from "vitest";
import { valuesChanged, valuesDiffer } from "./values.js";

describe("the values two sentences name", () => {
	test.each([
		["The copy runs at 02:00", "The copy runs at 04:00"],
		["Release 1.4.2 is out", "Release 1.5.0 is out"],
		["The build is number 41", "The build is number 42"],
		["Logs are in /var/log/garden", "Logs are in /var/log/shed"],
		["Deploy with `make release`", "Deploy with `make publish`"],
	])("changed: %s / %s", (a, b) => {
		expect(valuesChanged(a, b)).toBe(true);
		expect(valuesDiffer(a, b)).toBe(true);
	});

	test.each([
		["The copy runs every night", "The copy runs at 02:00"],
		["Deploy with `make release`", "Deploy with make"],
	])("a value in one alone: %s / %s", (a, b) => {
		expect(valuesDiffer(a, b)).toBe(true);
		expect(valuesChanged(a, b)).toBe(false);
	});

	test.each([
		["The copy runs at 2:00", "Die Kopie läuft um 02:00"],
		["Logs are in /var/log/garden.", "The logs sit in /var/log/garden"],
		["The hose is green", "The green hose"],
	])("the same: %s / %s", (a, b) => {
		expect(valuesDiffer(a, b)).toBe(false);
	});
});
