import type { ApprovalView } from "@neo/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PermissionCard } from "./PermissionCard";
import { PlanBody } from "./PlanBody";
import { PlanCard } from "./PlanCard";
import { QuestionCard } from "./QuestionCard";

// Nothing in a plan is approved unseen. Markdown does not draw HTML comments, link definitions, link addresses or the label
// of a code block; a plan that has any of them is shown as text first, with a note, and the formatted view is one tap away.

const NOW = 1_800_000_000_000;
const shown = (text: string) => ({ text, hidden: 0, nonAscii: false });
const base: ApprovalView = {
	id: "1766000000-1-0123456789ab",
	terminalId: "abcdefghij",
	claudeSession: "11111111-1111-4111-8111-111111111111",
	event: "PreToolUse",
	kind: "plan",
	tool: "ExitPlanMode",
	toolUse: "toolu_p",
	receivedAt: NOW,
	deadline: NOW + 900_000,
	state: "pending",
	class: "critical",
	reasons: ["plan-restores-mode"],
	display: { type: "plan", plan: "" },
	suggestions: [],
};
const planView = (plan: string): ApprovalView => ({
	...base,
	display: { type: "plan", plan },
});
const props = () => ({
	now: NOW,
	onAnswer: vi.fn(async () => {}),
	onShowTerminal: vi.fn(),
});

describe("the plan card shows the exact text first", () => {
	// every form in which Markdown does not draw some of the text; the word SECRET-STEP must be on the page in the first view
	const hostile: [string, string][] = [
		["a comment", "1. Fix\n\n<!-- SECRET-STEP -->\n\n2. Test"],
		["a script", "Fix <script>SECRET-STEP</script>"],
		["a link definition", "1. Fix\n\n[//]: # (SECRET-STEP)\n\n2. Test"],
		["a link definition in a quote", "> [//]: # (SECRET-STEP)"],
		["a link definition in a list", '- [x]: /u "SECRET-STEP"'],
		["one in a nested list", '- a\n  - b\n    - [x]: /u "SECRET-STEP"'],
		["one in a quote inside a list", '- a\n  > [x]: /u "SECRET-STEP"'],
		["an escaped bracket label", '[a\\]b]: /u "SECRET-STEP"'],
		["a label over two lines", '[a\nb]: /u "SECRET-STEP"'],
		["a footnote nobody refers to", "> [^z]: SECRET-STEP"],
		["a link address", "See [the docs](https://example.com/SECRET-STEP)"],
		["an image address", "![x](https://example.com/SECRET-STEP)"],
		["a code label", "```sh SECRET-STEP\necho hi\n```"],
		["a code label in a quote", "> ```sh SECRET-STEP\n> echo hi\n> ```"],
		["a code label in a list item", "- ```sh SECRET-STEP\n  echo hi\n  ```"],
		["a table cell beyond the header", "| a |\n|---|\n| 1 | SECRET-STEP |"],
		["a character code", "Fix&#8203; SECRET-STEP"],
	];
	for (const [name, plan] of hostile)
		it(`shows ${name} as text`, () => {
			const { container } = render(
				<PlanCard view={planView(plan)} {...props()} />,
			);
			expect(container.textContent).toContain("SECRET-STEP");
			expect(container.querySelector("pre")?.textContent).toBe(plan);
		});

	it("shows an ordinary plan as text too, the same way", () => {
		const plan = "# Steps\n\n1. do it\n2. **test** it";
		const { container } = render(
			<PlanCard view={planView(plan)} {...props()} />,
		);
		expect(container.querySelector("pre")?.textContent).toBe(plan);
		expect(container.querySelector("h1, strong")).toBeNull();
		expect(screen.getByRole("note").textContent).toMatch(/exact text/);
	});

	it("the formatted view is a tap away, warns that it can hide, and goes back to the text", () => {
		const plan = "Fix\n\n<!-- SECRET-STEP -->\n\nTest";
		const { container } = render(
			<PlanCard view={planView(plan)} {...props()} />,
		);
		fireEvent.click(screen.getByRole("button", { name: "Show formatted" }));
		expect(container.textContent).not.toContain("SECRET-STEP");
		expect(screen.getByRole("note").textContent).toMatch(/can hide parts/);
		fireEvent.click(screen.getByRole("button", { name: "Show as text" }));
		expect(container.textContent).toContain("SECRET-STEP");
	});

	it("Approve answers once from the text view", () => {
		const view = planView("Fix\n\n<!-- SECRET-STEP -->");
		const p = props();
		render(<PlanCard view={view} {...p} />);
		fireEvent.click(
			screen.getByRole("button", {
				name: "Approve (back to the mode before the plan)",
			}),
		);
		expect(p.onAnswer).toHaveBeenCalledWith(view, { verdict: "allow" });
	});

	it("marks the hidden characters the server made visible, as the other cards do", () => {
		const { container } = render(
			<PlanBody plan={"<b>x</b> a⟨U+200B⟩b ⟨U+202E⟩"} />,
		);
		expect(container.textContent).toContain("2 hidden characters made visible");
		expect(container.querySelectorAll(".cv-hidden-char")).toHaveLength(2);
	});
});

describe("the other approval cards draw only text", () => {
	const markup =
		"<!-- SECRET-STEP --> [a](https://example.com/SECRET-LINK) [//]: # (SECRET-DEF) <script>SECRET-TAG</script>";

	it("a command, its description, a question with its options, and a form are plain text", () => {
		const bash: ApprovalView = {
			...base,
			kind: "tool",
			tool: "Bash",
			event: "PermissionRequest",
			display: {
				type: "bash",
				command: shown(`echo hi # ${markup}`),
				description: shown(markup),
				background: false,
			},
		};
		const ask: ApprovalView = {
			...base,
			tool: "AskUserQuestion",
			kind: "question",
			display: {
				type: "question",
				questions: [
					{
						question: markup,
						shownQuestion: shown(markup),
						header: shown(markup),
						multiSelect: false,
						options: [
							{
								label: markup,
								shownLabel: shown(markup),
								description: shown(markup),
							},
						],
					},
				],
			},
		};
		for (const view of [bash, ask]) {
			const { container, unmount } = render(
				view.kind === "question" ? (
					<QuestionCard view={view} {...props()} />
				) : (
					<PermissionCard view={view} {...props()} />
				),
			);
			for (const part of [
				"SECRET-STEP",
				"SECRET-LINK",
				"SECRET-DEF",
				"SECRET-TAG",
			])
				expect(container.textContent, `${view.kind} ${part}`).toContain(part);
			expect(container.querySelector("script, a, img, iframe")).toBeNull();
			unmount();
		}
	});
});
