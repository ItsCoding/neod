import { describe, expect, it } from "vitest";
import {
	APP_IDS,
	APP_LABELS,
	LEVELS,
	NETWORKS,
	PRESET,
	parseRefusal,
	refusalMessage,
} from "./access.js";

describe("the access policy's shared data", () => {
	it("the preset has a known level for every app on every network", () => {
		for (const app of APP_IDS)
			for (const network of NETWORKS)
				expect(LEVELS).toContain(PRESET.levels[app][network]);
		expect(Object.keys(APP_LABELS)).toHaveLength(APP_IDS.length);
	});

	it("has the network app, hidden from the Internet in the preset", () => {
		expect(APP_IDS).toContain("network");
		expect(APP_LABELS.network).toBe("Network");
		expect(PRESET.levels.network).toEqual({
			lan: "full",
			tailscale: "full",
			internet: "hidden",
		});
	});

	it("has the two refusal sentences verbatim", () => {
		expect(refusalMessage("docker", "internet", "hidden")).toBe(
			"Docker is not available from the Internet.",
		);
		expect(refusalMessage("docker", "tailscale", "view")).toBe(
			"Docker is view only from Tailscale. Changes need your LAN.",
		);
	});

	it("reads a sentence back, for every app, network and reason", () => {
		for (const app of APP_IDS)
			for (const network of NETWORKS)
				for (const reason of ["hidden", "view"] as const)
					expect(parseRefusal(refusalMessage(app, network, reason))).toEqual({
						app,
						network,
						reason,
					});
		expect(parseRefusal("Something else failed.")).toBeUndefined();
		expect(parseRefusal("")).toBeUndefined();
	});
});
