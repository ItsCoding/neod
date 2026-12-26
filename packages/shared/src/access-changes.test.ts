import { describe, expect, it } from "vitest";
import { type Policy, PRESET } from "./access.js";
import { type PolicyChange, policyChanges } from "./access-changes.js";

const policy = (change: (p: Policy) => void): Policy => {
	const next = structuredClone(PRESET);
	change(next);
	return next;
};

/** The one change from the recommended policy to one with `change`. */
const one = (change: (p: Policy) => void) => {
	const lines = policyChanges(PRESET, policy(change));
	expect(lines).toHaveLength(1);
	return lines[0] as PolicyChange;
};

describe("the changes between two policies", () => {
	it("are none for the same policy", () => {
		expect(policyChanges(PRESET, structuredClone(PRESET))).toEqual([]);
	});

	it("says which level and marks only a higher one as wider", () => {
		expect(
			one((p) => {
				p.levels.docker.internet = "view";
			}),
		).toEqual({
			text: "Docker from Internet: Hidden → View only",
			wider: true,
		});
		expect(
			one((p) => {
				p.levels.files.internet = "hidden";
			}),
		).toEqual({
			text: "Files from Internet: Full → Hidden",
			wider: false,
		});
	});

	it.each([
		["sign-in switched on", "internet", { allowed: true }, true],
		["sign-in switched off", "tailscale", { allowed: false }, false],
		["a longer idle time", "tailscale", { idleMinutes: 60 }, true],
		["no idle end", "tailscale", { idleMinutes: null }, true],
		["a shorter idle time", "tailscale", { idleMinutes: 5 }, false],
		["a longer session", "tailscale", { maxHours: 24 }, true],
		["a shorter session", "tailscale", { maxHours: 1 }, false],
		[
			"another way for new browsers",
			"tailscale",
			{ newDevices: "button" },
			true,
		],
		["fewer ways for new browsers", "tailscale", { newDevices: "none" }, false],
	] as const)("%s is wider: %4$s", (_what, network, patch, wider) => {
		expect(
			one((p) => {
				Object.assign(p.signin[network], patch);
			}).wider,
		).toBe(wider);
	});

	it("does not call the rules of a network nobody signs in from wider", () => {
		expect(
			one((p) => {
				p.signin.internet.maxHours = 720;
			}).wider,
		).toBe(false);
	});

	it("marks an extra LAN range that is added", () => {
		expect(
			one((p) => {
				p.extraLan = ["10.9.0.0/16"];
			}),
		).toEqual({ text: "Extra LAN range added: 10.9.0.0/16", wider: true });
	});
});
