import type { AutonomyLevel } from "@neo/shared";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PhoneChip } from "./PromptBar";

// The phone's combined chip sheet carries the conversation's grant of web access (web access spec 6): shown while it holds, with its
// revoke; the desktop has its chip in the header. In Ask the grant does nothing, and the sheet says so.

const open = async (webGranted: boolean, level: AutonomyLevel = "normal") => {
	const onRevokeWeb = vi.fn();
	const user = userEvent.setup();
	render(
		<PhoneChip
			model="claude-sonnet-5-5"
			level={level}
			onModel={() => {}}
			onLevel={() => {}}
			webGranted={webGranted}
			onRevokeWeb={onRevokeWeb}
		/>,
	);
	await user.click(
		screen.getByRole("button", {
			name: level === "ask" ? /Ask/ : /Normal/,
		}),
	);
	return { user, onRevokeWeb };
};

describe("the phone's chip sheet", () => {
	it("shows 'Web: allowed' with its revoke while the conversation has the grant", async () => {
		const { user, onRevokeWeb } = await open(true);
		const dialog = await screen.findByRole("dialog");
		const item = within(dialog).getByRole("button", {
			name: "Web: allowed. Revoke",
		});
		expect(item.textContent).toContain("Web: allowed");
		await user.click(item);
		expect(onRevokeWeb).toHaveBeenCalledTimes(1);
	});

	it("in Ask says the grant is for Normal and does nothing here, and still takes it back", async () => {
		const { user, onRevokeWeb } = await open(true, "ask");
		const dialog = await screen.findByRole("dialog");
		const item = within(dialog).getByRole("button", {
			name: "Web: allowed in Normal. Revoke",
		});
		expect(item.textContent).toContain("Web: allowed in Normal");
		expect(item.textContent).toContain("In Ask the Assistant asks every time");
		expect(item.textContent).not.toContain("without asking");
		await user.click(item);
		expect(onRevokeWeb).toHaveBeenCalledTimes(1);
	});

	it("shows nothing about the web without the grant", async () => {
		await open(false);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByText(/Web: allowed/)).toBeNull();
	});
});
