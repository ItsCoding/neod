import { describe, expect, it } from "vitest";
import { stateWord } from "./rail";

describe("the header's state word", () => {
	it("says what a waiting run waits for", () => {
		expect(stateWord("waiting")).toBe("Waiting for you");
		expect(stateWord("running")).toBe("Working");
	});

	it("words the other states", () => {
		expect(stateWord("paused")).toBe("Paused");
		expect(stateWord("stopping")).toBe("Stopping");
		expect(stateWord("failed")).toBe("Failed");
		expect(stateWord("idle")).toBe("");
	});
});
