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
const header = () => screen.getAllByRole("button")[0]?.textContent ?? "";

describe("task and team tools", () => {
	it("TaskCreate is a Task row with the subject and the id", () => {
		render(
			<ToolCard
				item={call(
					"TaskCreate",
					{ subject: "say ok", description: "Reply with the word ok" },
					{ view: { task: { id: "1", subject: "say ok" } } },
				)}
				live={false}
			/>,
		);
		expect(header()).toContain("Task");
		expect(header()).toContain("say ok");
		expect(header()).toContain("#1");
		fireEvent.click(screen.getAllByRole("button")[0] as HTMLElement);
		expect(screen.getByText("Reply with the word ok")).toBeTruthy();
	});

	it("TaskUpdate shows the new status, from the input or the result, else the fields", () => {
		const { unmount } = render(
			<ToolCard
				item={call(
					"TaskUpdate",
					{ taskId: "1", status: "completed" },
					{ view: {} },
				)}
				live={false}
			/>,
		);
		expect(header()).toContain("#1");
		expect(header()).toContain("→ completed");
		unmount();
		const second = render(
			<ToolCard
				item={call(
					"TaskUpdate",
					{ taskId: "2" },
					{ view: { statusChange: { from: "pending", to: "in_progress" } } },
				)}
				live={false}
			/>,
		);
		expect(header()).toContain("→ in_progress");
		second.unmount();
		render(
			<ToolCard
				item={call(
					"TaskUpdate",
					{ taskId: "3", owner: "scout" },
					{ view: { updatedFields: ["owner"] } },
				)}
				live={false}
			/>,
		);
		expect(header()).toContain("owner");
	});

	it("TaskList, TaskGet, TeamCreate and TeamDelete are slim rows, none is the generic JSON card", () => {
		const cases: Array<[string, unknown, ToolResultView | undefined, string]> =
			[
				["TaskList", {}, undefined, "list"],
				["TaskGet", { taskId: "2" }, undefined, "#2"],
				["TeamCreate", { team_name: "m3t" }, undefined, "m3t"],
				["TeamDelete", {}, { teamName: "m3t" }, "m3t"],
			];
		for (const [name, input, view, target] of cases) {
			const { container, unmount } = render(
				<ToolCard
					item={call(name, input, { view: view ?? {} })}
					live={false}
				/>,
			);
			expect(header(), name).toContain(target);
			expect(header(), name).not.toContain("Tool");
			expect(container.querySelector(".asst-tc"), name).toBeNull();
			unmount();
		}
	});

	it("a call of another shape is the generic card", () => {
		render(
			<ToolCard item={call("TaskCreate", { nothing: true })} live={false} />,
		);
		expect(header()).toContain("Tool");
	});

	it("never renders a task subject or a member name as HTML", () => {
		const { container } = render(
			<ToolCard
				item={call(
					"TaskCreate",
					{ subject: "<img src=x onerror=alert(1)>", description: "<b>x</b>" },
					{ view: { task: { id: "1" } } },
				)}
				live={false}
			/>,
		);
		fireEvent.click(screen.getAllByRole("button")[0] as HTMLElement);
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("b")).toBeNull();
		expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
	});
});
