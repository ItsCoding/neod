import type { ToolCallItem, ToolResultView } from "@neo/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ToolCard } from "./ToolCard";

function call(
	name: string,
	input: unknown,
	result?: { text?: string; view?: ToolResultView; isError?: boolean },
): ToolCallItem {
	return {
		id: "toolu_1",
		at: "t",
		lane: "main",
		kind: "tool-call",
		messageId: "m",
		name,
		input,
		status: result ? "done" : "running",
		...(result
			? {
					result: {
						at: "t",
						text: result.text ?? "",
						isError: result.isError ?? false,
						truncated: false,
						images: 0,
						...(result.view ? { view: result.view } : {}),
					},
				}
			: {}),
	};
}

const header = () => screen.getByRole("button").textContent ?? "";
const open = (name: RegExp | string) =>
	fireEvent.click(screen.getByRole("button", { name }));

describe("Agent", () => {
	const input = {
		description: "Review",
		prompt: "p",
		subagent_type: "reviewer",
		name: "rev",
	};
	const view: ToolResultView = {
		agentType: "reviewer",
		name: "rev",
		color: "green",
		resolvedModel: "claude-sonnet-5-5",
		status: "teammate_spawned",
	};

	it("shows a subagent card, also as the older Task tool, without tmux details", () => {
		for (const name of ["Agent", "Task"]) {
			const { container, unmount } = render(
				<ToolCard
					item={call(name, input, { text: "done", view })}
					live={false}
				/>,
			);
			expect(header()).toContain("Review");
			open(/Review/);
			expect(screen.getByText("reviewer")).toBeTruthy();
			expect(screen.getByText("rev")).toBeTruthy();
			expect(screen.getByText("claude-sonnet-5-5")).toBeTruthy();
			expect(container.querySelector(".cv-dot.is-green")).not.toBeNull();
			expect(container.textContent).not.toContain("%");
			unmount();
		}
	});

	it("says an async agent runs in the background, and ignores an unknown colour", () => {
		const { container } = render(
			<ToolCard
				item={call("Agent", input, { view: { isAsync: true, color: "x y" } })}
				live={false}
			/>,
		);
		expect(header()).toContain("running in the background");
		open(/Review/);
		expect(container.querySelector(".cv-dot")).toBeNull();
	});
});

describe("AskUserQuestion", () => {
	const input = {
		questions: [
			{
				header: "Pick",
				question: "Which one?",
				multiSelect: false,
				options: [
					{ label: "A", description: "first" },
					{ label: "B", description: "second" },
				],
			},
		],
	};

	it("highlights the chosen answer and its buttons are disabled", () => {
		render(
			<ToolCard
				item={call("AskUserQuestion", input, {
					text: "User has answered",
					view: { answers: { "Which one?": "A" } },
				})}
				live={false}
			/>,
		);
		expect(header()).toContain("answered");
		fireEvent.click(screen.getByRole("button", { name: /Pick/ }));
		const a = screen.getByRole("button", { name: "A" }) as HTMLButtonElement;
		expect(a.disabled).toBe(true);
		expect(a.getAttribute("aria-pressed")).toBe("true");
		expect(
			screen.getByRole("button", { name: "B" }).getAttribute("aria-pressed"),
		).toBe("false");
		expect(screen.queryByText("Answer in the terminal")).toBeNull();
	});

	it("marks every chosen label of a multi-select", () => {
		render(
			<ToolCard
				item={call("AskUserQuestion", input, {
					view: { answers: { "Which one?": "A, B" } },
				})}
				live={false}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /Pick/ }));
		expect(
			screen.getByRole("button", { name: "A" }).getAttribute("aria-pressed"),
		).toBe("true");
		expect(
			screen.getByRole("button", { name: "B" }).getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("an unanswered question says to answer in the terminal", () => {
		render(<ToolCard item={call("AskUserQuestion", input)} live />);
		expect(header()).toContain("waiting for you");
		fireEvent.click(screen.getByRole("button", { name: /Pick/ }));
		expect(screen.getByText("Answer in the terminal")).toBeTruthy();
		for (const label of ["A", "B"]) {
			const button = screen.getByRole("button", {
				name: label,
			}) as HTMLButtonElement;
			expect(button.disabled).toBe(true);
			expect(button.getAttribute("aria-pressed")).toBe("false");
		}
	});
});

describe("TodoWrite", () => {
	it("is a checklist with a done count", () => {
		const todos = [
			{
				content: "Write tests",
				status: "completed",
				activeForm: "Writing tests",
			},
			{
				content: "Run tests",
				status: "in_progress",
				activeForm: "Running tests",
			},
			{ content: "Ship", status: "pending", activeForm: "Shipping" },
		];
		render(
			<ToolCard
				item={call("TodoWrite", { todos }, { text: "ok" })}
				live={false}
			/>,
		);
		expect(header()).toContain("3 tasks");
		expect(header()).toContain("1 of 3 done");
		open(/3 tasks/);
		const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
		expect(boxes.map((box) => box.checked)).toEqual([true, false, false]);
		expect(screen.getByText("Running tests")).toBeTruthy();
		expect(screen.getByText("Write tests")).toBeTruthy();
	});
});

describe("WebFetch and WebSearch", () => {
	it("names the host of a fetch and its status", () => {
		render(
			<ToolCard
				item={call(
					"WebFetch",
					{ url: "https://docs.example.org/x", prompt: "summarize" },
					{ text: "page", view: { code: 200, codeText: "OK" } },
				)}
				live={false}
			/>,
		);
		expect(header()).toContain("docs.example.org");
		expect(header()).toContain("200 OK");
		open(/docs\.example\.org/);
		expect(screen.getByText("summarize")).toBeTruthy();
		expect(screen.getByText("page")).toBeTruthy();
	});

	it("lists the links of a search as text, not as anchors", () => {
		const { container } = render(
			<ToolCard
				item={call(
					"WebSearch",
					{ query: "q" },
					{
						view: {
							searchCount: 1,
							links: [{ title: "T", url: "https://a.example/p" }],
						},
					},
				)}
				live={false}
			/>,
		);
		expect(header()).toContain("1 search");
		open(/q/);
		expect(screen.getByText("T")).toBeTruthy();
		expect(screen.getByText("https://a.example/p")).toBeTruthy();
		expect(container.querySelector("a")).toBeNull();
	});
});

describe("housekeeping rows", () => {
	const rows: [string, unknown, ToolResultView | undefined, string[]][] = [
		[
			"SendMessage",
			{ to: "lead", message: "hello" },
			{ success: true },
			["Message", "to lead"],
		],
		[
			"TaskStop",
			{ task_id: "t1" },
			{ taskType: "local_bash", command: "tail -f log" },
			["local_bash: tail -f log"],
		],
		[
			"Monitor",
			{ command: "tail -f log", description: "Watch the log" },
			undefined,
			["Watch the log"],
		],
		["Skill", { skill: "review" }, undefined, ["/review"]],
		["ToolSearch", { query: "slack" }, { matches: 2 }, ["slack", "2 matches"]],
		["ListAgents", {}, undefined, ["agents"]],
		["ExitPlanMode", { plan: "# Plan\n\nDo it" }, undefined, ["plan"]],
	];

	it.each(rows)(
		"%s has its own row, not the generic JSON card",
		(name, input, view, texts) => {
			const { container } = render(
				<ToolCard
					item={call(name, input, {
						text: "result",
						...(view ? { view } : {}),
					})}
					live={false}
				/>,
			);
			for (const text of texts) expect(header()).toContain(text);
			fireEvent.click(screen.getByRole("button"));
			expect(container.querySelector("details")).toBeNull();
		},
	);

	it("shows the message of a SendMessage as a bubble, and a Monitor command folded", () => {
		const { unmount } = render(
			<ToolCard
				item={call(
					"SendMessage",
					{ to: "lead", message: "hello" },
					{ text: "sent" },
				)}
				live={false}
			/>,
		);
		open(/lead/);
		expect(screen.getByText("hello")).toBeTruthy();
		unmount();
		render(
			<ToolCard
				item={call(
					"Monitor",
					{ command: "tail -f log", description: "Watch" },
					{ text: "x" },
				)}
				live={false}
			/>,
		);
		open(/Watch/);
		expect(screen.getByText("tail -f log")).toBeTruthy();
	});

	it("a SendMessage that failed says failed", () => {
		render(
			<ToolCard
				item={call(
					"SendMessage",
					{ to: "lead", message: "m" },
					{ view: { success: false } },
				)}
				live={false}
			/>,
		);
		expect(header()).toContain("failed");
	});

	it("a slim row has no body to open", () => {
		render(
			<ToolCard
				item={call("Skill", { skill: "review" }, { text: "r" })}
				live={false}
			/>,
		);
		fireEvent.click(screen.getByRole("button"));
		expect(document.querySelector(".asst-tx")).toBeNull();
	});

	it("ExitPlanMode renders the plan as Markdown and says denied", () => {
		const { container } = render(
			<ToolCard
				item={call(
					"ExitPlanMode",
					{ plan: "# Plan\n\nDo it" },
					{ text: "no", isError: true },
				)}
				live={false}
			/>,
		);
		expect(header()).toContain("denied");
		fireEvent.click(screen.getByRole("button"));
		expect(container.textContent).toContain("Do it");
	});
});
