import { describe, expect, it } from "vitest";
import {
	APP_IDS,
	APP_LABELS,
	atServer,
	LEVELS,
	mayApproveFrom,
	NETWORKS,
	NEW_DEVICES,
	type Network,
	offersDevices,
	PRESET,
	parseRefusal,
	refusalMessage,
	SIGNIN_DEFAULTS,
} from "./access.js";

describe("new browsers", () => {
	it("approving from a device works on the home network and on Tailscale, never from the internet", () => {
		for (const settings of ["view", "full"] as const)
			expect(NETWORKS.filter((n) => mayApproveFrom(n, settings))).toEqual([
				"lan",
				"tailscale",
			]);
		expect(mayApproveFrom("elsewhere" as Network, "full")).toBe(false);
	});

	it("a network on which Settings is hidden only refuses", () => {
		expect(NETWORKS.filter((n) => mayApproveFrom(n, "hidden"))).toEqual([]);
	});

	it("says which choices include the owner's devices, and what answers at the server", () => {
		expect(NEW_DEVICES.filter(offersDevices)).toEqual([
			"device-button",
			"device-cli",
		]);
		expect(
			NEW_DEVICES.filter((v) => v !== "none").map((v) => [v, atServer(v)]),
		).toEqual([
			["device-button", "button"],
			["button", "button"],
			["device-cli", "cli"],
			["cli", "cli"],
		]);
	});

	it("gives the devices to the home network only, as recommended", () => {
		expect(SIGNIN_DEFAULTS.lan.newDevices).toBe("device-button");
		expect(SIGNIN_DEFAULTS.tailscale.newDevices).toBe("cli");
		expect(SIGNIN_DEFAULTS.internet.newDevices).toBe("none");
	});
});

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
