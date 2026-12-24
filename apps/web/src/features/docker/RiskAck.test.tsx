import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RiskAck, riskLine } from "./RiskAck";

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

describe("the note on published ports", () => {
	it("speaks of no gateway for an app on another box", () => {
		render(
			<RiskAck
				box="box-2"
				risks={["published_ports"]}
				acknowledged={[]}
				onChange={() => {}}
			/>,
		);
		expect(
			screen.getByText(/an app on box-2 is reached by its direct port/),
		).toBeTruthy();
		expect(document.body.textContent).not.toContain("gateway");
	});
});
