import { describe, expect, it } from "vitest";
import {
	AUTO_CONFIRM,
	chipLabel,
	LEVEL_ORDER,
	levelChange,
	MODELS,
	modelLabel,
} from "./autonomy";

describe("the autonomy switch", () => {
	it("asks for a confirmation before Auto, from every other level", () => {
		expect(levelChange("ask", "auto")).toBe("confirm");
		expect(levelChange("normal", "auto")).toBe("confirm");
	});

	it("switches at once to Ask and to Normal, also away from Auto", () => {
		expect(levelChange("auto", "ask")).toBe("apply");
		expect(levelChange("auto", "normal")).toBe("apply");
		expect(levelChange("ask", "normal")).toBe("apply");
		expect(levelChange("normal", "ask")).toBe("apply");
	});

	it("does nothing for the level it is already on, Auto included (no second question)", () => {
		for (const level of LEVEL_ORDER)
			expect(levelChange(level, level)).toBe("none");
	});

	it("says what Auto means in the confirmation: the host shell runs as root and can bypass the always-ask rule", () => {
		expect(AUTO_CONFIRM.message).toMatch(/host shell/);
		expect(AUTO_CONFIRM.message).toMatch(/root/);
		expect(AUTO_CONFIRM.message).toMatch(/bypass/);
	});
});

describe("the model menu", () => {
	it("offers the three models, Sonnet first", () => {
		expect(MODELS.map((m) => m.id)).toEqual([
			"claude-sonnet-5-5",
			"claude-opus-5-5",
			"claude-haiku-5-5",
		]);
		expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
	});
	it("writes the phone chip as level and model", () => {
		expect(chipLabel("normal", "claude-sonnet-5-5")).toBe(
			"Normal · Sonnet 5.5",
		);
		expect(chipLabel("auto", "claude-haiku-5-5")).toBe("Auto · Haiku 5.5");
	});
});
