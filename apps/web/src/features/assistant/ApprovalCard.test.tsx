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

describe("a card that says what changes", () => {
	const shown = (change: string[]) =>
		render(
			<ApprovalCard
				view={view({
					tool: "agent_files_write",
					command: null,
					title: "Write over a file in Agent files",
					details: '{"name":"plan.md","text":"the input"}',
					change,
				})}
				access={{ kind: "actionable" }}
				onAnswer={vi.fn()}
			/>,
		);
	const lines = () =>
		Array.from(
			document.querySelectorAll(".asst-ch-l"),
			(line) => line.textContent,
		);

	it("draws the change in place of the input, folded after 20 lines, and opens all of it", async () => {
		const user = userEvent.setup();
		const change = [
			"- old",
			...Array.from({ length: 30 }, (_, i) => `+ step ${i + 1}`),
		];
		shown(change);
		expect(document.body.textContent).not.toContain("the input");
		expect(lines()).toEqual(change.slice(0, 20));
		expect(document.querySelector(".asst-ch-l")?.className).toContain("is-del");
		await user.click(screen.getByRole("button", { name: "Show all 31 lines" }));
		expect(lines()).toEqual(change);
		await user.click(screen.getByRole("button", { name: "Show fewer lines" }));
		expect(lines()).toHaveLength(20);
	});

	it("a short change needs no button, and lines are text", () => {
		shown(["+ <img src=x onerror=alert(1)>"]);
		expect(lines()).toEqual(["+ <img src=x onerror=alert(1)>"]);
		expect(document.querySelector("img")).toBeNull();
		expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
	});

	it("says where no line changes", () => {
		shown([]);
		expect(screen.getByText("No line changes.")).toBeTruthy();
	});

	it("shows the change also when neod wrote lines for the card, under its own heading", () => {
		render(
			<ApprovalCard
				view={view({
					tool: "memory_page_write",
					command: null,
					title: "New page in Memory",
					details: '{"paragraphs":[{"text":"the input"}]}',
					lines: [{ label: "Page", text: "Shed" }],
					change: ["+ The shed is green."],
					heading: "The new page",
				})}
				access={{ kind: "actionable" }}
				onAnswer={vi.fn()}
			/>,
		);
		expect(screen.getByText("Shed")).toBeTruthy();
		expect(screen.getByText("The new page")).toBeTruthy();
		expect(lines()).toEqual(["+ The shed is green."]);
		expect(document.body.textContent).not.toContain("the input");
	});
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

describe("a card that asks to run something", () => {
	const hidden = ["\u202e", "\u200b", "\u001b"];
	const drawn = (patch: Partial<ApprovalView>) => {
		render(
			<ApprovalCard
				view={view(patch)}
				access={{ kind: "actionable" }}
				onAnswer={vi.fn()}
			/>,
		);
		const text = document.body.textContent ?? "";
		for (const mark of hidden) expect(text).not.toContain(mark);
		return text;
	};

	it("shows marks for characters that would change how it reads", () => {
		const text = drawn({
			title: "Run \u202ethis?",
			command: "rm \u202etxt.exe \u001b[8mhidden",
			details: "cwd /tmp\u200b",
			output: "done \u202e",
		});
		expect(text).toContain("Run ⟨U+202E⟩this?");
		// every character of what will run is there, the escape ones too
		expect(text).toContain("rm ⟨U+202E⟩txt.exe ⟨U+001B⟩[8mhidden");
		expect(text).toContain("cwd /tmp⟨U+200B⟩");
		expect(text).toContain("done ⟨U+202E⟩");
	});

	it("shows them in the file it would write and in the lines that change", () => {
		const text = drawn({
			tool: "files_write",
			command: null,
			input: {
				scope: { stack: "web" },
				path: "a\u202etxt.sh",
				content: "echo \u200bhi",
			},
		});
		expect(text).toContain("a⟨U+202E⟩txt.sh");
		expect(text).toContain("echo ⟨U+200B⟩hi");
		const change = drawn({
			tool: "agent_files_write",
			command: null,
			change: ["+ step \u202eone"],
		});
		expect(change).toContain("+ step ⟨U+202E⟩one");
	});
});
