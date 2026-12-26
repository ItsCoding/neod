import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "./ApprovalCard";
import { approvalView, toolLabel, toolView } from "./tools";

// The card of memory_correct and memory_delete: what neod has stored, as rows. Never the model's raw input.

const card = {
	title: "Delete a fact",
	lines: [
		{ label: "Now", text: "The <b>NAS</b> sleeps until 02:30.\u202e" },
		{ label: "Change", text: "It will be deleted for good." },
		{ label: "Project", text: "No project" },
		{ label: "Said by", text: "You, in your own words" },
	],
};

const waiting = {
	chatId: "c1",
	approvalId: "call-1",
	tool: "memory_delete",
	risk: "always" as const,
	summary: "Delete a fact Now The NAS sleeps until 02:30.",
	input: { fact: "f-secret-id" },
	card,
};

const draw = (view: NonNullable<ReturnType<typeof approvalView>>) =>
	render(
		<ApprovalCard
			view={view}
			access={{ kind: "actionable" }}
			onAnswer={vi.fn()}
		/>,
	);

describe("the card that changes a fact", () => {
	it("shows neod's own lines as labelled rows, as text, and no input", () => {
		const view = approvalView(null, waiting);
		if (!view) throw new Error("no card");
		const { container } = draw(view);
		expect(screen.getByText("Delete a fact")).toBeTruthy();
		const labels = [...container.querySelectorAll("dt")].map(
			(dt) => dt.textContent,
		);
		expect(labels).toEqual(["Now", "Change", "Project", "Said by"]);
		expect(container.querySelector("dd")?.textContent).toContain(
			"The <b>NAS</b> sleeps",
		);
		// a character that would reorder the line is written out
		expect(container.textContent).not.toContain("\u202e");
		expect(container.querySelector("dd b")).toBeNull();
		expect(container.textContent).not.toContain("f-secret-id");
		expect(container.querySelector("pre")).toBeNull();
		expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
			"Allow",
			"Deny",
		]);
	});

	it("keeps its name and hides the input after the answer", () => {
		const part = toolView({
			type: "tool-memory_delete",
			toolCallId: "call-1",
			state: "output-available",
			input: { fact: "f-secret-id" },
			output: { text: "Denied.", denied: true },
		});
		const view = approvalView(part);
		expect(view?.title).toBe("Delete a fact");
		expect(view?.details).toBeNull();
	});

	it("names both tools on their rows", () => {
		expect(
			toolLabel({ name: "memory_correct", title: null, input: {} }).verb,
		).toBe("Correct a fact");
		expect(
			toolLabel({ name: "memory_delete", title: null, input: {} }).verb,
		).toBe("Delete a fact");
	});

	it("leaves other tools' cards as they were", () => {
		const view = approvalView(null, {
			chatId: "c1",
			approvalId: "call-2",
			tool: "stack_power",
			risk: "control",
			summary: "Stop a stack",
			input: { stack: "immich" },
		});
		expect(view?.details).toContain("immich");
		expect(view?.lines).toBeNull();
	});
});
