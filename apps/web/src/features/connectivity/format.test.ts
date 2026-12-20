import { describe, expect, it } from "vitest";
import {
	durationText,
	latencyText,
	stateKind,
	stateText,
	targetWhat,
	uptimeText,
} from "./format";

describe("latencyText", () => {
	it("is short and honest about the unit", () => {
		expect(latencyText(null)).toBe("-");
		expect(latencyText(undefined)).toBe("-");
		expect(latencyText(0.42)).toBe("0.4 ms");
		expect(latencyText(9.96)).toBe("10 ms");
		expect(latencyText(48.4)).toBe("48 ms");
		expect(latencyText(999)).toBe("999 ms");
		expect(latencyText(1400)).toBe("1.4 s");
	});
});

describe("uptimeText", () => {
	it("never shows 100 % for an uptime that lost something", () => {
		expect(uptimeText(1)).toBe("100 %");
		expect(uptimeText(0.99999)).toBe("99.99 %");
		expect(uptimeText(0.9993)).toBe("99.93 %");
		expect(uptimeText(0)).toBe("0.00 %");
		expect(uptimeText(null)).toBe("-");
	});
});

describe("durationText", () => {
	it("reads in the largest sensible units", () => {
		expect(durationText(0)).toBe("0 s");
		expect(durationText(42_000)).toBe("42 s");
		expect(durationText(5 * 60_000)).toBe("5 min");
		expect(durationText(2 * 3_600_000 + 10 * 60_000)).toBe("2 h 10 min");
		expect(durationText(3 * 3_600_000)).toBe("3 h");
		expect(durationText(3 * 86_400_000 + 4 * 3_600_000)).toBe("3 d 4 h");
		expect(durationText(-5)).toBe("0 s");
	});
});

describe("states", () => {
	it("maps a state to a dot and words", () => {
		expect(stateKind({ state: "up" })).toBe("running");
		expect(stateKind({ state: "down" })).toBe("error");
		expect(stateKind({ state: "unknown" })).toBe("neutral");
		expect(stateKind({ state: "off" })).toBe("stopped");
		expect(stateText({ state: "up", enabled: true, failures: 0 })).toBe("Up");
		expect(stateText({ state: "down", enabled: true, failures: 3 })).toBe(
			"Down",
		);
		expect(stateText({ state: "unknown", enabled: true, failures: 0 })).toBe(
			"Checking",
		);
		expect(stateText({ state: "unknown", enabled: true, failures: 2 })).toBe(
			"Not answering",
		);
		expect(stateText({ state: "off", enabled: true, failures: 0 })).toBe(
			"Not set up here",
		);
		expect(stateText({ state: "off", enabled: false, failures: 0 })).toBe(
			"Switched off",
		);
	});
});

describe("targetWhat", () => {
	const base = {
		host: null,
		port: null,
		url: null,
		query: null,
		builtin: null,
	};
	it("says what a target reaches", () => {
		expect(targetWhat({ ...base, kind: "icmp", host: "1.1.1.1" })).toBe(
			"1.1.1.1",
		);
		expect(
			targetWhat({ ...base, kind: "tcp", host: "192.168.1.20", port: 443 }),
		).toBe("192.168.1.20:443");
		expect(
			targetWhat({ ...base, kind: "https", url: "https://example.com/x" }),
		).toBe("example.com/x");
		expect(targetWhat({ ...base, kind: "dns", query: "example.com" })).toBe(
			"example.com (this host's resolver)",
		);
		expect(
			targetWhat({
				...base,
				kind: "dns",
				query: "example.com",
				host: "9.9.9.9",
			}),
		).toBe("example.com asked at 9.9.9.9");
		expect(targetWhat({ ...base, kind: "builtin", builtin: "nas" })).toBe(
			"The NAS (NFS port)",
		);
	});
});
