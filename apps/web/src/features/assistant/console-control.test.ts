import type { ChatState } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	type ControlMode,
	canHandBack,
	canStop,
	canTakeOver,
	controlMode,
	dimsAgentMarker,
	isInteractive,
	isViewOnly,
	modeText,
	settleRequest,
	showsAgentMarker,
	startRequest,
} from "./console-control";

describe("who holds the console", () => {
	it("follows the run state: the Assistant drives while it runs or waits for an approval, the owner holds control while paused", () => {
		expect(controlMode("running")).toBe("driving");
		expect(controlMode("waiting")).toBe("waiting");
		expect(controlMode("paused")).toBe("owner");
		expect(controlMode("stopping")).toBe("stopping");
	});

	it("is idle when no run is active (stopped, done, failed, interrupted, none yet)", () => {
		for (const state of [
			"idle",
			"done",
			"failed",
			"interrupted",
		] as ChatState[])
			expect(controlMode(state)).toBe("idle");
		expect(controlMode(null)).toBe("idle");
	});

	it("takes over in two steps: asked, then paused at the step boundary", () => {
		const asked = startRequest("take-over", "running");
		expect(asked).toEqual({ kind: "take-over", from: "running" });
		expect(controlMode("running", asked)).toBe("pausing");
		// the run reaches the boundary and says paused: the request is answered
		expect(controlMode("paused", asked)).toBe("owner");
	});

	it("hands back in two steps: asked, then the run continues", () => {
		const asked = startRequest("hand-back", "paused");
		expect(controlMode("paused", asked)).toBe("handing-back");
		expect(controlMode("running", asked)).toBe("driving");
	});

	it("an answered request is dropped, so a later driving phase never looks like pausing", () => {
		const take = startRequest("take-over", "running");
		expect(settleRequest("running", take)).toBe(take);
		// the run stopped at an approval instead of the step boundary: that is another state, the request is gone
		expect(settleRequest("waiting", take)).toBeNull();
		// the run paused: answered. Resumed from another tab: the old request must be gone by then.
		const settled = settleRequest("paused", take);
		expect(settled).toBeNull();
		expect(controlMode("running", settled)).toBe("driving");
		// the same for a hand back, and for a run that ended
		const back = startRequest("hand-back", "paused");
		expect(settleRequest("paused", back)).toBe(back);
		expect(settleRequest("running", back)).toBeNull();
		expect(settleRequest("done", take)).toBeNull();
		expect(settleRequest("running", null)).toBeNull();
	});

	it("a run that waits for an approval is at a step boundary already: take over is not offered, and a pending one does not show pausing", () => {
		expect(startRequest("take-over", "waiting")).toBeNull();
		const asked = startRequest("take-over", "running");
		expect(controlMode("waiting", asked)).toBe("waiting");
	});

	it("a run that ends while a take over is pending leaves the pane idle, not pausing", () => {
		const asked = startRequest("take-over", "running");
		expect(controlMode("done", asked)).toBe("idle");
		expect(controlMode("stopping", asked)).toBe("stopping");
		expect(controlMode("idle", asked)).toBe("idle");
	});

	it("offers take over only while the Assistant drives and hand back only while the owner holds control", () => {
		expect(startRequest("take-over", "paused")).toBeNull();
		expect(startRequest("take-over", "done")).toBeNull();
		expect(startRequest("take-over", "stopping")).toBeNull();
		expect(startRequest("hand-back", "running")).toBeNull();
		expect(startRequest("hand-back", "idle")).toBeNull();
		// a second click while the first is unanswered asks nothing new
		const first = startRequest("take-over", "running");
		expect(startRequest("take-over", "running", first)).toBeNull();
		const back = startRequest("hand-back", "paused");
		expect(startRequest("hand-back", "paused", back)).toBeNull();
	});
});

describe("the view-only flag", () => {
	const modes: ControlMode[] = [
		"idle",
		"driving",
		"waiting",
		"pausing",
		"owner",
		"handing-back",
		"stopping",
	];

	it("is off only while the owner holds control", () => {
		for (const mode of modes) {
			expect(isInteractive(mode)).toBe(mode === "owner");
			expect(isViewOnly(mode)).toBe(mode !== "owner");
		}
	});

	it("is on again at once when the owner hands back, before the run continues", () => {
		const asked = startRequest("hand-back", "paused");
		expect(isViewOnly(controlMode("paused", asked))).toBe(true);
	});

	it("stays on while a take over is pending", () => {
		const asked = startRequest("take-over", "running");
		expect(isViewOnly(controlMode("running", asked))).toBe(true);
	});
});

describe("the actions of each mode", () => {
	it("take over while driving, hand back while the owner holds control, stop in every mode with a run that can still be stopped", () => {
		expect(canTakeOver("driving")).toBe(true);
		expect(canTakeOver("pausing")).toBe(false);
		expect(canTakeOver("waiting")).toBe(false);
		expect(canTakeOver("owner")).toBe(false);
		expect(canHandBack("owner")).toBe(true);
		expect(canHandBack("handing-back")).toBe(false);
		expect(canHandBack("driving")).toBe(false);
		for (const mode of [
			"driving",
			"waiting",
			"pausing",
			"owner",
			"handing-back",
		] as const)
			expect(canStop(mode)).toBe(true);
		expect(canStop("idle")).toBe(false);
		expect(canStop("stopping")).toBe(false);
	});
});

describe("the agent marker", () => {
	it("shows in every mode but idle, and is dimmed while the owner holds control", () => {
		expect(showsAgentMarker("idle")).toBe(false);
		expect(showsAgentMarker("driving")).toBe(true);
		expect(showsAgentMarker("owner")).toBe(true);
		expect(dimsAgentMarker("owner")).toBe(true);
		expect(dimsAgentMarker("driving")).toBe(false);
	});
});

describe("the mode strip words", () => {
	it("names the machine where the owner's keys go and says nothing is running when idle", () => {
		expect(modeText("owner", "web01").hint).toContain("web01");
		expect(modeText("idle", "web01").title).toBe("No run is active");
		expect(modeText("driving", null).title).toBe("Assistant is driving");
		expect(modeText("waiting", "web01").hint).toMatch(/Answer the question/);
	});
});
