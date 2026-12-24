import type { ApprovalView, ToolCallItem } from "@neo/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { keptApp } from "@/test/kept-app";
import { ToolCard } from "../cards/ToolCard";
import { ApprovalsContext, contextOf } from "./context";
import { FormCard } from "./FormCard";
import { PlanCard } from "./PlanCard";
import { QuestionCard } from "./QuestionCard";

const NOW = 1_800_000_000_000;
const shown = (text: string) => ({ text, hidden: 0, nonAscii: false });
const base: ApprovalView = {
	id: "1766000000-1-0123456789ab",
	terminalId: "abcdefghij",
	claudeSession: "11111111-1111-4111-8111-111111111111",
	event: "PreToolUse",
	kind: "question",
	tool: "AskUserQuestion",
	toolUse: "toolu_q",
	receivedAt: NOW,
	deadline: NOW + 900_000,
	state: "pending",
	class: "ordinary",
	reasons: [],
	display: { type: "question", questions: [] },
	suggestions: [],
};

const option = (label: string) => ({
	label,
	shownLabel: shown(label),
	description: shown(""),
});
const question: ApprovalView = {
	...base,
	display: {
		type: "question",
		questions: [
			{
				question: "Which database?",
				shownQuestion: shown("Which database?"),
				header: shown("DB"),
				multiSelect: false,
				options: [option("SQLite"), option("Postgres")],
			},
			{
				question: "Which?",
				shownQuestion: shown("Which?"),
				header: shown("Pick"),
				multiSelect: true,
				options: [option("a"), option("b")],
			},
		],
	},
};

const answer = () => vi.fn(async () => {});
const props = (onAnswer = answer()) => ({
	now: NOW,
	onAnswer,
	onShowTerminal: vi.fn(),
});

describe("QuestionCard", () => {
	it("needs every answer and joins multi-select labels", () => {
		const onAnswer = answer();
		render(<QuestionCard view={question} {...props(onAnswer)} />);
		const submit = screen.getByRole("button", { name: "Submit" });
		expect(submit.hasAttribute("disabled")).toBe(true);
		fireEvent.click(screen.getByLabelText("SQLite"));
		expect(submit.hasAttribute("disabled")).toBe(true);
		fireEvent.click(screen.getByLabelText("a"));
		fireEvent.click(screen.getByLabelText("b"));
		expect(submit.hasAttribute("disabled")).toBe(false);
		fireEvent.click(submit);
		expect(onAnswer).toHaveBeenCalledWith(question, {
			verdict: "allow",
			answers: { "Which database?": "SQLite", "Which?": "a, b" },
		});
	});

	it("Other sends the typed text", () => {
		const onAnswer = answer();
		render(<QuestionCard view={question} {...props(onAnswer)} />);
		fireEvent.click(screen.getAllByLabelText("Other")[0] as HTMLElement);
		fireEvent.change(screen.getByLabelText("Other answer"), {
			target: { value: "DuckDB" },
		});
		fireEvent.click(screen.getByLabelText("a"));
		fireEvent.click(screen.getByRole("button", { name: "Submit" }));
		expect(onAnswer).toHaveBeenCalledWith(question, {
			verdict: "allow",
			answers: { "Which database?": "DuckDB", "Which?": "a" },
		});
	});

	it("Decline sends a deny, and a closed card points to the terminal", () => {
		const onAnswer = answer();
		const { unmount } = render(
			<QuestionCard view={question} {...props(onAnswer)} />,
		);
		fireEvent.click(screen.getByRole("button", { name: "Decline" }));
		expect(onAnswer).toHaveBeenCalledWith(question, { verdict: "deny" });
		unmount();
		const onShow = vi.fn();
		render(
			<QuestionCard
				view={{
					...question,
					state: "superseded",
					endReason: "answered-elsewhere",
				}}
				now={NOW}
				onAnswer={onAnswer}
				onShowTerminal={onShow}
			/>,
		);
		fireEvent.click(
			screen.getByRole("button", { name: "Answer it in the terminal" }),
		);
		expect(onShow).toHaveBeenCalled();
	});
});

describe("PlanCard", () => {
	const plan: ApprovalView = {
		...base,
		kind: "plan",
		tool: "ExitPlanMode",
		display: { type: "plan", plan: "# Steps\n\n1. do it" },
	};
	it("is approved once or sent back with feedback", () => {
		const onAnswer = answer();
		const { unmount } = render(<PlanCard view={plan} {...props(onAnswer)} />);
		expect(screen.getByText(/Steps/)).toBeTruthy();
		fireEvent.click(
			screen.getByRole("button", {
				name: "Approve (back to the mode before the plan)",
			}),
		);
		expect(onAnswer).toHaveBeenCalledWith(plan, { verdict: "allow" });
		unmount();
		const second = answer();
		render(<PlanCard view={plan} {...props(second)} />);
		fireEvent.change(screen.getByLabelText(/Feedback for Claude/), {
			target: { value: "smaller steps" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Keep planning" }));
		expect(second).toHaveBeenCalledWith(plan, {
			verdict: "deny",
			message: "smaller steps",
		});
	});
});

describe("extra fields on the question and plan cards", () => {
	it("a plan with an unknown field shows the flag line, the extra block and the factor note", () => {
		const plan: ApprovalView = {
			...base,
			kind: "plan",
			tool: "ExitPlanMode",
			class: "critical",
			reasons: ["unknown-input", "dangerous-flag", "plan-restores-mode"],
			display: {
				type: "plan",
				plan: "# Steps\n\n1. do it",
				flags: ["Runs outside the sandbox"],
				extra: shown('{\n  "allowedPrompts": ["x"]\n}'),
			},
		};
		const { container } = render(<PlanCard view={plan} {...props()} />);
		expect(container.querySelector(".cv-flags")?.textContent).toContain(
			"Runs outside the sandbox",
		);
		expect(screen.getByText("Other settings Claude asked for")).toBeTruthy();
		expect(container.querySelector(".cv-extras")?.textContent).toContain(
			"allowedPrompts",
		);
		expect(screen.getByText("Asks you to confirm")).toBeTruthy();
	});

	it("a question with an unknown field shows the extra block and the factor note", () => {
		const critical: ApprovalView = {
			...question,
			class: "critical",
			reasons: ["unknown-input"],
			display: {
				...(question.display as Extract<
					ApprovalView["display"],
					{ type: "question" }
				>),
				extra: shown('{\n  "questions[0].preview": "x"\n}'),
			},
		};
		const { container } = render(<QuestionCard view={critical} {...props()} />);
		expect(screen.getByText("Other settings Claude asked for")).toBeTruthy();
		expect(container.querySelector(".cv-extras")?.textContent).toContain(
			"questions[0].preview",
		);
		expect(screen.getByText("Asks you to confirm")).toBeTruthy();
	});

	it("an ordinary plan and question show none of it", () => {
		const ordinaryPlan: ApprovalView = {
			...base,
			kind: "plan",
			tool: "ExitPlanMode",
			display: { type: "plan", plan: "# Steps\n\n1. do it" },
		};
		for (const [name, node] of [
			["plan", <PlanCard key="p" view={ordinaryPlan} {...props()} />],
			["question", <QuestionCard key="q" view={question} {...props()} />],
		] as const) {
			const { container, unmount } = render(node);
			// the card itself is on screen, so the absences below are not an empty render
			expect(
				container.querySelector(name === "plan" ? ".cv-plan" : ".cv-q"),
			).not.toBeNull();
			expect(container.querySelector(".cv-extras")).toBeNull();
			expect(container.querySelector(".cv-flags")).toBeNull();
			expect(screen.queryByText("Asks you to confirm")).toBeNull();
			expect(screen.queryByText("Other settings Claude asked for")).toBeNull();
			unmount();
		}
	});
});

describe("FormCard", () => {
	const form: ApprovalView = {
		...base,
		event: "Elicitation",
		kind: "form",
		tool: "mcp__demo",
		display: {
			type: "form",
			server: "demo",
			message: shown("Which team?"),
			fields: [
				{
					name: "count",
					title: shown("Count"),
					type: "number",
					required: true,
					min: 1,
					max: 10,
				},
				{
					name: "urgent",
					title: shown("Urgent"),
					type: "boolean",
					required: false,
				},
				{
					name: "team",
					title: shown("Team"),
					type: "enum",
					required: false,
					options: ["red", "blue"],
				},
			],
		},
	};
	it("sends typed values and refuses a missing required field", () => {
		const onAnswer = answer();
		render(<FormCard view={form} {...props(onAnswer)} />);
		expect(screen.getByText("demo asks:")).toBeTruthy();
		const send = screen.getByRole("button", { name: "Send" });
		expect(send.hasAttribute("disabled")).toBe(true);
		fireEvent.change(screen.getByLabelText(/Count/), {
			target: { value: "11" },
		});
		expect(send.hasAttribute("disabled")).toBe(true);
		fireEvent.change(screen.getByLabelText(/Count/), {
			target: { value: "3" },
		});
		fireEvent.click(screen.getByLabelText(/Urgent/));
		fireEvent.change(screen.getByLabelText(/Team/), {
			target: { value: "blue" },
		});
		expect(send.hasAttribute("disabled")).toBe(false);
		fireEvent.click(send);
		expect(onAnswer).toHaveBeenCalledWith(form, {
			verdict: "allow",
			content: { count: 3, urgent: true, team: "blue" },
		});
	});
});

describe("the thread", () => {
	const call = (over: Partial<ToolCallItem> = {}): ToolCallItem =>
		({
			id: "toolu_q",
			at: "t",
			lane: "main",
			kind: "tool-call",
			name: "AskUserQuestion",
			input: { questions: [{ header: "DB", question: "Which?", options: [] }] },
			status: "running",
			...over,
		}) as ToolCallItem;

	it("points a pending question to the dock", () => {
		const scroll = vi.fn();
		const original = HTMLElement.prototype.scrollIntoView;
		HTMLElement.prototype.scrollIntoView = scroll;
		const dock = document.createElement("div");
		dock.className = "cv-dock";
		document.body.append(dock);
		render(
			<ApprovalsContext.Provider value={contextOf([question], [], NOW)}>
				<ToolCard item={call()} live />
			</ApprovalsContext.Provider>,
		);
		expect(screen.getByText(/Waiting for your answer below/)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Go there" }));
		expect(scroll).toHaveBeenCalled();
		HTMLElement.prototype.scrollIntoView = original;
		dock.remove();
	});

	it("marks calls answered in neo, only when the hook decided", () => {
		const done = call({
			id: "toolu_b",
			name: "Bash",
			input: { command: "ls" },
			status: "done",
			result: {
				at: "t",
				text: "",
				isError: false,
				truncated: false,
				images: 0,
				permission: { decision: "accept", source: "hook" },
			},
		});
		const { unmount } = render(
			<ApprovalsContext.Provider value={contextOf([], ["toolu_b"], NOW)}>
				<ToolCard item={done} live={false} />
			</ApprovalsContext.Provider>,
		);
		expect(screen.getByText("allowed in neod")).toBeTruthy();
		unmount();
		render(
			<ApprovalsContext.Provider value={contextOf([], [], NOW)}>
				<ToolCard item={done} live={false} />
			</ApprovalsContext.Provider>,
		);
		expect(screen.queryByText("allowed in neod")).toBeNull();
		expect(screen.getByText("allowed by hook")).toBeTruthy();
	});
});

// A typed answer lives in the card only: on a phone its app must not be dropped while the question is open.
describe("an answer that is being written keeps the phone app mounted", () => {
	const later = (view: ApprovalView) => ({
		...props(),
		view,
		now: view.deadline + 1,
	});

	it("a question card", () => {
		const { Kept, held } = keptApp();
		const { rerender } = render(<QuestionCard view={question} {...props()} />, {
			wrapper: Kept,
		});
		expect(held()).toBe(false);
		fireEvent.click(screen.getByLabelText("SQLite"));
		expect(held()).toBe(true);
		rerender(<QuestionCard {...later(question)} />);
		expect(held()).toBe(false);
	});

	it("a plan card", () => {
		const { Kept, held } = keptApp();
		const view: ApprovalView = {
			...base,
			kind: "plan",
			tool: "ExitPlanMode",
			display: { type: "plan", plan: "1. do it" },
		};
		const { rerender } = render(<PlanCard view={view} {...props()} />, {
			wrapper: Kept,
		});
		expect(held()).toBe(false);
		fireEvent.change(screen.getByLabelText(/Feedback for Claude/), {
			target: { value: "smaller steps" },
		});
		expect(held()).toBe(true);
		rerender(<PlanCard {...later(view)} />);
		expect(held()).toBe(false);
	});

	it("a form card", () => {
		const { Kept, held } = keptApp();
		const view: ApprovalView = {
			...base,
			event: "Elicitation",
			kind: "form",
			tool: "mcp__demo",
			display: {
				type: "form",
				server: "demo",
				message: shown("Which team?"),
				fields: [
					{
						name: "name",
						title: shown("Name"),
						type: "string",
						required: true,
					},
				],
			},
		};
		const { rerender } = render(<FormCard view={view} {...props()} />, {
			wrapper: Kept,
		});
		expect(held()).toBe(false);
		fireEvent.change(screen.getByLabelText(/Name/), {
			target: { value: "red" },
		});
		expect(held()).toBe(true);
		rerender(<FormCard {...later(view)} />);
		expect(held()).toBe(false);
	});
});
