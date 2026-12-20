import type {
	CrewState,
	NeedsYou,
	SessionSummary,
	TaskItem,
} from "@neo/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readDismissed } from "./dismissed";
import { NeedsYouBanner, needText } from "./NeedsYouBanner";
import { TeamStrip } from "./TeamStrip";
import { TodoStrip } from "./TodoStrip";

vi.mock("./LaneView", () => ({
	LaneView: ({ agentId }: { agentId: string }) => (
		<div>{`lane of ${agentId}`}</div>
	),
}));

afterEach(() => {
	localStorage.clear();
});

const need = (
	kind: NeedsYou["kind"],
	extra: Partial<NeedsYou> = {},
): NeedsYou => ({
	id: `${kind}:${extra.who ?? ""}`,
	kind,
	since: 1000,
	...extra,
});

describe("NeedsYouBanner", () => {
	const props = () => ({
		terminalId: "abcdefghij",
		approvalPending: false,
		onShowTerminal: vi.fn(),
		onShowAgent: vi.fn(),
	});

	it("shows what needs the owner in order and dismisses per device", () => {
		const p = props();
		render(
			<NeedsYouBanner
				{...p}
				needs={[
					need("waiting", { detail: "permission prompt" }),
					need("teammate-idle", { who: "critic", agentId: "critic1" }),
					need("task-completed", { detail: "say ok", who: "scout" }),
				]}
			/>,
		);
		expect(screen.getByRole("status")).toBeTruthy();
		expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(
			[
				expect.stringContaining("Claude waits for you (permission prompt)"),
				expect.stringContaining("critic is idle and waits for instructions"),
				expect.stringContaining("Task done: say ok (scout)"),
			],
		);
		fireEvent.click(
			screen.getByRole("button", { name: "Answer in the terminal" }),
		);
		expect(p.onShowTerminal).toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Show critic" }));
		expect(p.onShowAgent).toHaveBeenCalledWith("critic1");
		fireEvent.click(
			screen.getByRole("button", {
				name: "Dismiss: Task done: say ok (scout)",
			}),
		);
		expect(readDismissed("abcdefghij").size).toBe(1);
		expect(screen.getAllByRole("listitem")).toHaveLength(2);
	});

	it("a dismissed notice comes back with a new since", () => {
		const first = need("task-completed", { detail: "a", who: "scout" });
		const { rerender } = render(
			<NeedsYouBanner {...props()} needs={[first]} />,
		);
		fireEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
		expect(screen.queryByRole("listitem")).toBeNull();
		rerender(
			<NeedsYouBanner {...props()} needs={[{ ...first, since: 2000 }]} />,
		);
		expect(screen.getByRole("listitem")).toBeTruthy();
	});

	it("leaves the answer to the approval card while one is pending", () => {
		render(
			<NeedsYouBanner
				{...props()}
				approvalPending
				needs={[need("waiting", { detail: "permission prompt" })]}
			/>,
		);
		expect(
			screen.queryByRole("button", { name: "Answer in the terminal" }),
		).toBeNull();
		expect(screen.getByRole("button", { name: /Dismiss/ })).toBeTruthy();
	});

	it("a waiting teammate sends the owner to the terminal; the words are plain", () => {
		expect(
			needText(
				need("teammate-waiting", { who: "scout", detail: "permission prompt" }),
			),
		).toBe("scout waits for you (permission prompt)");
		expect(needText(need("waiting"))).toBe("Claude waits for you");
		render(
			<NeedsYouBanner
				{...props()}
				needs={[need("teammate-waiting", { who: "scout" })]}
			/>,
		);
		expect(
			screen.getByRole("button", { name: "Answer in the terminal" }),
		).toBeTruthy();
	});

	it("shows nothing without needs and text only for a hostile name", () => {
		const { container, rerender } = render(
			<NeedsYouBanner {...props()} needs={[]} />,
		);
		expect(container.firstChild).toBeNull();
		rerender(
			<NeedsYouBanner
				{...props()}
				needs={[need("teammate-idle", { who: "<img src=x onerror=alert(1)>" })]}
			/>,
		);
		expect(container.querySelector("img")).toBeNull();
	});
});

const member = (name: string, over: Record<string, unknown> = {}) => ({
	name,
	state: "idle" as const,
	...over,
});
const crewOf = (over: Partial<CrewState> = {}): CrewState => ({
	team: {
		name: "m3t",
		members: [
			member("scout", { color: "blue", state: "busy", lane: "scout-session" }),
			member("critic", {
				color: "green",
				state: "waiting",
				lane: "critic-session",
			}),
			member("ghost", { state: "unknown" }),
		] as never[],
	},
	tasks: [],
	needs: [],
	...over,
});

describe("TeamStrip", () => {
	it("is hidden without a team", () => {
		const { container } = render(<TeamStrip crew={null} />);
		expect(container.firstChild).toBeNull();
		const none = render(<TeamStrip crew={crewOf({ team: null })} />);
		expect(none.container.firstChild).toBeNull();
	});

	it("shows members with colour and state word", () => {
		const { container } = render(<TeamStrip crew={crewOf()} />);
		expect(screen.getByText("working")).toBeTruthy();
		expect(screen.getByText("waiting for you")).toBeTruthy();
		expect(container.querySelector(".cv-dot.is-blue")).not.toBeNull();
		// a member without a transcript is no button, and an unknown state has no word
		expect(screen.queryByRole("button", { name: /ghost/ })).toBeNull();
		expect(screen.getByText("ghost")).toBeTruthy();
	});

	it("opens one member's lane at a time", () => {
		render(<TeamStrip crew={crewOf()} />);
		fireEvent.click(screen.getByRole("button", { name: /scout/ }));
		expect(screen.getByText("lane of scout-session")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /critic/ }));
		expect(screen.queryByText("lane of scout-session")).toBeNull();
		expect(screen.getByText("lane of critic-session")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(screen.queryByText("lane of critic-session")).toBeNull();
	});

	it("can be told which lane to open", () => {
		const onOpen = vi.fn();
		render(<TeamStrip crew={crewOf()} open="critic-session" onOpen={onOpen} />);
		expect(screen.getByText("lane of critic-session")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(onOpen).toHaveBeenCalledWith(null);
	});
});

const task = (
	id: string,
	status: TaskItem["status"],
	extra: Partial<TaskItem> = {},
): TaskItem => ({
	id,
	subject: `task ${id}`,
	status,
	blockedBy: [],
	...extra,
});
const summaryWith = (todos: SessionSummary["todos"]): SessionSummary => ({
	turn: "idle",
	queued: [],
	todos,
	usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, messages: 0 },
	contextTokens: 0,
	agents: {},
});

describe("TodoStrip", () => {
	it("counts, names the current task and marks blocked ones", () => {
		render(
			<TodoStrip
				summary={null}
				crew={crewOf({
					tasks: [
						task("1", "completed", { owner: "scout" }),
						task("2", "in_progress", { activeForm: "Saying done" }),
						task("3", "pending", { blockedBy: ["2"] }),
					],
				})}
			/>,
		);
		const line = screen.getByRole("button", { name: /Tasks: 1 of 3 done/ });
		expect(line.textContent).toContain("now: Saying done");
		expect(line.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(line);
		expect(line.getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText("scout")).toBeTruthy();
		expect(screen.getAllByText("blocked")).toHaveLength(1);
	});

	it("a task whose blocker is done is not blocked", () => {
		render(
			<TodoStrip
				summary={null}
				crew={crewOf({
					tasks: [
						task("1", "completed"),
						task("2", "pending", { blockedBy: ["1"] }),
					],
				})}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /Tasks/ }));
		expect(screen.queryByText("blocked")).toBeNull();
	});

	it("falls back to the lead's todos without a task list and hides when empty", () => {
		const { container, rerender } = render(
			<TodoStrip
				crew={crewOf()}
				summary={summaryWith({
					main: [
						{ content: "a", status: "pending" },
						{ content: "b", status: "pending" },
					],
				})}
			/>,
		);
		expect(
			screen.getByRole("button", { name: /Tasks: 0 of 2 done/ }),
		).toBeTruthy();
		rerender(<TodoStrip crew={crewOf()} summary={summaryWith({})} />);
		expect(container.firstChild).toBeNull();
		rerender(<TodoStrip crew={null} summary={null} />);
		expect(container.firstChild).toBeNull();
	});
});
