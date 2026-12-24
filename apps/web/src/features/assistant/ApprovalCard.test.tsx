import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "./ApprovalCard";
import type { ApprovalView } from "./tools";

const view = (patch: Partial<ApprovalView> = {}): ApprovalView => ({
	approvalId: "a1",
	toolCallId: "a1",
	tool: "host_shell",
	status: "wait",
	title: "Run a command on the host?",
	command: "virsh list --all",
	details: null,
	machine: null,
	risk: "shell",
	canGrant: false,
	web: null,
	canGrantWeb: false,
	lines: null,
	output: null,
	failure: null,
	...patch,
});

const buttons = () => ({
	allow: screen.getByRole("button", { name: "Allow" }),
	deny: screen.getByRole("button", { name: "Deny" }),
});

describe("the approval card's buttons", () => {
	it("stay disabled after an answer went through, until the card leaves the wait (no second answer)", async () => {
		const user = userEvent.setup();
		const onAnswer = vi.fn().mockResolvedValue(undefined);
		const { rerender } = render(
			<ApprovalCard
				view={view()}
				access={{ kind: "actionable" }}
				onAnswer={onAnswer}
			/>,
		);
		await user.click(buttons().allow);
		await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));
		// the answer resolved, and the card has not closed yet: no button works
		expect(buttons().allow.hasAttribute("disabled")).toBe(true);
		expect(buttons().deny.hasAttribute("disabled")).toBe(true);
		await user.click(buttons().deny);
		await user.click(buttons().allow);
		expect(onAnswer).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("alert")).toBeNull();
		// the card closes (the watch said so): the buttons are gone
		rerender(
			<ApprovalCard
				view={view({ status: "ran" })}
				access={{ kind: "actionable" }}
				onAnswer={onAnswer}
			/>,
		);
		expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
	});

	it("work again when the answer failed, and show why", async () => {
		const user = userEvent.setup();
		const onAnswer = vi
			.fn()
			.mockRejectedValueOnce(new Error("The server is not reachable."))
			.mockResolvedValue(undefined);
		render(
			<ApprovalCard
				view={view()}
				access={{ kind: "actionable" }}
				onAnswer={onAnswer}
			/>,
		);
		await user.click(buttons().allow);
		expect((await screen.findByRole("alert")).textContent).toContain(
			"not reachable",
		);
		expect(buttons().allow.hasAttribute("disabled")).toBe(false);
		await user.click(buttons().deny);
		await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
		expect(onAnswer).toHaveBeenLastCalledWith("deny", false);
	});
});
