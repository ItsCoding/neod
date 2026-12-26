import { applyPreset, PRESET, PRESET_IDS } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { saveGuard, validatePolicy } from "./policy.js";

// The presets of Access by network against the server's own rules for a save.
describe.each(PRESET_IDS)("the preset %s", (id) => {
	const next = applyPreset(structuredClone(PRESET), id);

	it("is a policy the server takes", () => {
		expect(validatePolicy(next)).toEqual(next);
	});

	it("can be saved from the home network only", () => {
		expect(saveGuard(next, "lan")).toBeNull();
		expect(saveGuard(next, "tailscale")).toBe(
			"This would stop you from changing the policy from Tailscale.",
		);
		expect(saveGuard(next, "internet")).toBe(
			"This would stop you from changing the policy from the Internet.",
		);
	});
});
