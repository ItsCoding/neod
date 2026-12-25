import type { ApprovalDisplay, ApprovalView } from "@neo/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionCard } from "./PermissionCard";
import { PlanCard } from "./PlanCard";
import { QuestionCard } from "./QuestionCard";

const view = (over: Partial<ApprovalView> = {}): ApprovalView => ({
	id: "1766000000-1-0123456789ab",
	terminalId: "abcdefghij",
	claudeSession: "11111111-1111-4111-8111-111111111111",
	event: "PermissionRequest",
	kind: "tool",
	tool: "Bash",
	receivedAt: Date.now(),
	deadline: Date.now() + 900_000,
	state: "pending",
	class: "critical",
	reasons: ["bash"],
	display: {
		type: "bash",
		command: { text: "npm run build", hidden: 0, nonAscii: false },
		background: false,
	},
	suggestions: [],
	...over,
});

const props = (v: ApprovalView) => ({
	view: v,
	now: Date.now(),
	onAnswer: vi.fn(async () => {}),
	onShowTerminal: vi.fn(),
});

// jsdom has no layout: the text is this high, the box around it has this much room, and the row below takes 20 of it
let height = 0;
const room = 100;
beforeEach(() => {
	height = 0;
	vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
		function (this: Element) {
			return this.classList.contains("cv-approval-body") ? height : 0;
		},
	);
	vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(
		function (this: Element) {
			if (this.classList.contains("cv-approval-text")) return room;
			if (!this.classList.contains("cv-approval-body")) return 0;
			return this.nextElementSibling ? room - 20 : Math.min(height, room);
		},
	);
});
afterEach(() => vi.restoreAllMocks());

const body = (container: HTMLElement) =>
	container.querySelector(".cv-approval-body") as HTMLElement;
const moreLine = () => screen.queryByRole("button", { name: "More below" });

const plan: ApprovalDisplay = {
	type: "plan",
	plan: "Do it",
};
const question: ApprovalDisplay = { type: "question", questions: [] };

describe("the note that an answer is confirmed", () => {
	it.each([
		["permission", PermissionCard, view()],
		["plan", PlanCard, view({ kind: "plan", display: plan })],
		["question", QuestionCard, view({ kind: "question", display: question })],
	])(
		"stands outside the text of a %s card, above its buttons",
		(_name, Card, v) => {
			const { container } = render(<Card {...props(v)} />);
			const note = screen.getByText("Asks you to confirm");
			expect(body(container).contains(note)).toBe(false);
			// the last thing before the buttons
			expect(
				note.closest(".cv-approval-text")?.nextElementSibling?.className,
			).toBe("cv-approval-actions");
		},
	);
});

describe("a card's text that is cut", () => {
	it("says that there is more, scrolls down on a press and stops saying it at the end", () => {
		height = 300;
		const { container } = render(<PermissionCard {...props(view())} />);
		const el = body(container);
		Object.defineProperty(el, "scrollTop", { writable: true, value: 0 });
		const more = moreLine() as HTMLElement;
		expect(more.classList.contains("is-end")).toBe(false);
		fireEvent.click(more);
		expect(el.scrollTop).toBe(64);
		el.scrollTop = 300 - (room - 20);
		fireEvent.scroll(el);
		// still there, only hidden: nothing below it moves
		expect(more.isConnected).toBe(true);
		expect(more.classList.contains("is-end")).toBe(true);
	});

	it("is a named tab stop", () => {
		height = 300;
		const { container } = render(<PermissionCard {...props(view())} />);
		const el = body(container);
		expect(el.getAttribute("tabindex")).toBe("0");
		expect(screen.getByRole("group", { name: "What is asked" })).toBe(el);
	});

	it("has no line and no tab stop where it fits", () => {
		// all of it fits into the box, though not beside a line
		height = 90;
		const { container } = render(<PermissionCard {...props(view())} />);
		expect(moreLine()).toBeNull();
		expect(body(container).hasAttribute("tabindex")).toBe(false);
		expect(body(container).hasAttribute("role")).toBe(false);
		expect(body(container).hasAttribute("aria-label")).toBe(false);
	});
});

describe("Always…", () => {
	it("puts the focus on the list of choices, not on one, and brings a warning into view", async () => {
		const shown = vi.fn(function (this: Element) {
			return this;
		});
		Element.prototype.scrollIntoView = shown;
		render(
			<PermissionCard
				{...props(
					view({
						suggestions: [
							{
								index: 0,
								type: "setMode",
								label: "Allow everything",
								mode: "bypassPermissions",
								bypass: true,
								warning: "Nothing will ask you again",
							},
						],
					}),
				)}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Always…" }));
		const list = screen.getByRole("list", { name: "Always allow" });
		expect(document.activeElement).toBe(list);
		await vi.waitFor(() =>
			expect(shown.mock.contexts).toContain(
				screen.getByText("Nothing will ask you again").parentElement,
			),
		);
		delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
	});
});
