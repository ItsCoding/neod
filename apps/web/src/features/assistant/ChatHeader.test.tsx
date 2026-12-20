import type { AssistantChat, AutonomyLevel } from "@neo/shared";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ChatHeader } from "./ChatHeader";

// The conversation's grant of web access shows as a chip that can be taken back (web access spec 4.1). The grant holds in Normal; in
// Ask it stays on the chat but does nothing, and the chip says so instead of claiming the Assistant may search without asking.

const chat = (level: AutonomyLevel, webGranted: boolean): AssistantChat => ({
	id: "c1",
	title: "c1",
	model: "claude-sonnet-5-5",
	level,
	state: "idle",
	costMicros: 0,
	needsYou: false,
	grantedMachines: [],
	webGranted,
	createdAt: 1,
	updatedAt: 1,
});

const header = (level: AutonomyLevel, webGranted: boolean) => {
	const onRevokeWeb = vi.fn();
	render(
		<ChatHeader
			title="c1"
			chat={chat(level, webGranted)}
			state="idle"
			costMicros={0}
			live={false}
			warnChatUsd={5}
			machine={null}
			mode="idle"
			canConsole={false}
			conOpen={false}
			onRail={() => {}}
			onTakeOver={() => {}}
			onHandBack={() => {}}
			onStop={() => {}}
			onConsole={() => {}}
			onRevoke={() => {}}
			onRevokeWeb={onRevokeWeb}
		/>,
	);
	return onRevokeWeb;
};

describe("the web chip of the header", () => {
	it("in Normal says the web is allowed and takes it back", async () => {
		const onRevokeWeb = header("normal", true);
		const chip = screen.getByRole("button", { name: "Web: allowed. Revoke" });
		expect(chip.classList.contains("is-off")).toBe(false);
		await userEvent.setup().click(chip);
		expect(onRevokeWeb).toHaveBeenCalledTimes(1);
	});

	it("in Ask says the grant is for Normal, shows it as inactive, and can still take it back", async () => {
		const onRevokeWeb = header("ask", true);
		const chip = screen.getByRole("button", {
			name: "Web: allowed in Normal. Revoke",
		});
		expect(chip.textContent).toContain("Web: allowed in Normal");
		expect(chip.classList.contains("is-off")).toBe(true);
		await userEvent.setup().click(chip);
		expect(onRevokeWeb).toHaveBeenCalledTimes(1);
	});

	it("without the grant shows no chip", () => {
		header("ask", false);
		expect(screen.queryByRole("button", { name: /Web: allowed/ })).toBeNull();
	});
});
