import { describe, expect, it } from "vitest";
import { riskLine } from "./RiskAck";

describe("a risk key as a line", () => {
	it("says what a setting without a value of its own is", () => {
		expect(riskLine("privileged|web|true")).toBe("web: Runs privileged");
		expect(riskLine("network_mode_host|web|")).toContain("web: ");
	});

	it("draws a key with a code it does not know by its code", () => {
		expect(riskLine("network_mode_[redacted]|web|")).toBe(
			"web: network_mode_[redacted]",
		);
	});
});
