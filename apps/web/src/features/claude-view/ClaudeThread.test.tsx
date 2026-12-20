import type { SessionSummary, ThreadItem } from "@neo/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeThread } from "./ClaudeThread";
import { FullContext } from "./full";
import { LaneContext, useLaneApi } from "./lane-context";
import { EMPTY_VIEW, type ViewState } from "./store";

const base = { at: "t", lane: "main" } as const;
const user = (text: string, id = `u-${text}`, extra: object = {}): ThreadItem =>
	({
		...base,
		id,
		kind: "user-message",
		text,
		origin: "human",
		images: 0,
		...extra,
	}) as ThreadItem;
const text = (value: string): ThreadItem =>
	({
		...base,
		id: `a-${value}`,
		kind: "assistant-text",
		messageId: "m",
		text: value,
	}) as ThreadItem;
const thinking = (value: string, redacted?: true): ThreadItem =>
	({
		...base,
		id: `t-${value}`,
		kind: "assistant-thinking",
		messageId: "m",
		text: value,
		...(redacted ? { redacted } : {}),
	}) as ThreadItem;

const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
	turn: "idle",
	queued: [],
	todos: {},
	usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, messages: 0 },
	contextTokens: 0,
	agents: {},
	...over,
});

const stateWith = (
	items: ThreadItem[],
	over: Partial<ViewState> = {},
): ViewState => ({
	...EMPTY_VIEW,
	sessionId: "s1",
	items,
	summary: summary(),
	...over,
});

const thread = (state: ViewState, onLoadOlder = () => {}) =>
	render(
		<ClaudeThread
			state={state}
			onLoadOlder={onLoadOlder}
			loadingOlder={false}
		/>,
	);

// jsdom has no ResizeObserver, which the stick-to-bottom hook needs.
beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});
afterEach(() => vi.unstubAllGlobals());

const NoLane = () => <div />;
const TextLane = ({ agentId }: { agentId: string }) => (
	<div>{`lane of ${agentId}`}</div>
);

/** A lane that says which conversation it was given. */
const Probe = ({ agentId }: { agentId: string }) => {
	const api = useLaneApi();
	return (
		<div>{`lane ${agentId} of ${api?.sessionId} earlier=${api?.earlier === true}`}</div>
	);
};

/** A lane that says what a card of its row would be allowed to ask the server for. */
const FullProbe = ({ agentId }: { agentId: string }) => {
	const full = useContext(FullContext);
	return <div>{`full of ${agentId}: ${full?.sessionId ?? "none"}`}</div>;
};

describe("ClaudeThread", () => {
	it("renders each item kind, thinking collapsed and Claude's text as Markdown without raw HTML", () => {
		const { container } = thread(
			stateWith([
				user("hi"),
				thinking("secret plan"),
				text("**bold** <img src=x>"),
			]),
		);
		expect(screen.getByText("hi")).toBeTruthy();
		expect(screen.getByText("Thinking").closest("details")?.open).toBe(false);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getByText("bold").tagName).toBe("STRONG");
	});

	it("says thinking was redacted without a body", () => {
		const { container } = thread(stateWith([thinking("", true)]));
		expect(screen.getByText("Thinking (redacted)")).toBeTruthy();
		expect(container.querySelector("details")).toBeNull();
	});

	it("marks queued and teammate messages with chips; a task-notification record is a notice row, not a bubble", () => {
		const { container } = thread(
			stateWith([
				user("later", "u1", { origin: "queued" }),
				user("hey", "u2", { origin: "teammate", from: "lead" }),
				user("<output-file>/tmp/x</output-file>", "u3", {
					origin: "task-notification",
				}),
			]),
		);
		expect(screen.getByText("queued")).toBeTruthy();
		expect(screen.getByText("from lead")).toBeTruthy();
		expect(screen.getByText("Background task finished")).toBeTruthy();
		expect(screen.queryByText(/output-file/)).toBeNull();
		expect(container.querySelectorAll(".asst-user")).toHaveLength(2);
	});

	it("a teammate message shows the teammate's name and colour", () => {
		const members = [
			{ name: "scout", color: "blue", state: "idle" },
		] as never[];
		const withApi = (items: ThreadItem[]) =>
			render(
				<LaneContext.Provider
					value={{
						terminalId: "abcdefghij",
						sessionId: null,
						agents: {},
						members,
						Lane: NoLane,
					}}
				>
					<ClaudeThread
						state={stateWith(items)}
						onLoadOlder={vi.fn()}
						loadingOlder={false}
					/>
				</LaneContext.Provider>,
			);
		const own = withApi([
			user("hi", "t1", { origin: "teammate", from: "critic", color: "green" }),
			user("yo", "t2", { origin: "teammate", from: "scout" }),
			user("x", "t3", { origin: "teammate", from: "ghost", color: "nope" }),
		]);
		expect(screen.getByText("from critic")).toBeTruthy();
		const dots = [...own.container.querySelectorAll(".cv-dot")].map(
			(d) => d.className,
		);
		// the wrapper's colour, then the member's colour; an unknown colour and an unknown member show no dot
		expect(dots).toEqual(["cv-dot is-green", "cv-dot is-blue"]);
	});

	it("a task notification is a slim row that can open its agent", () => {
		const notice = {
			...base,
			id: "n1",
			kind: "task-notice",
			taskId: "a1",
			status: "completed",
			summary: 'Agent "echo check" completed',
		} as ThreadItem;
		const { container } = render(
			<LaneContext.Provider
				value={{
					terminalId: "abcdefghij",
					sessionId: null,
					agents: { a1: { agentId: "a1" } },
					members: [],
					Lane: TextLane,
				}}
			>
				<ClaudeThread
					state={stateWith([notice])}
					onLoadOlder={vi.fn()}
					loadingOlder={false}
				/>
			</LaneContext.Provider>,
		);
		expect(screen.getByText('Agent "echo check" completed')).toBeTruthy();
		expect(container.querySelector(".asst-user")).toBeNull();
		fireEvent.click(
			screen.getByRole("button", { name: "Show the agent's work" }),
		);
		expect(screen.getByText("lane of a1")).toBeTruthy();
		fireEvent.click(
			screen.getByRole("button", { name: "Hide the agent's work" }),
		);
		expect(screen.queryByText("lane of a1")).toBeNull();
	});

	it("a task notification of nothing this session knows is only the row", () => {
		thread(
			stateWith([
				{
					...base,
					id: "n2",
					kind: "task-notice",
					taskId: "zz",
					status: "failed",
					summary: "build",
				} as ThreadItem,
			]),
		);
		expect(screen.getByText("build")).toBeTruthy();
		expect(screen.getByText("failed")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /agent's work/ })).toBeNull();
	});

	it("shows slash commands, their output, notices and tool calls", () => {
		thread(
			stateWith([
				{
					...base,
					id: "c1",
					kind: "local-command",
					command: "/model",
					args: "opus",
				} as ThreadItem,
				{
					...base,
					id: "c2",
					kind: "local-command-output",
					text: "Set model",
				} as ThreadItem,
				{
					...base,
					id: "n1",
					kind: "notice",
					tone: "warn",
					text: "Rate limited",
				} as ThreadItem,
				{
					...base,
					id: "k1",
					kind: "tool-call",
					messageId: "m",
					name: "Bash",
					input: { command: "ls" },
					status: "running",
				} as ThreadItem,
			]),
		);
		expect(screen.getByText("/model opus")).toBeTruthy();
		expect(screen.getByText("Set model")).toBeTruthy();
		expect(screen.getByText("Rate limited").parentElement?.className).toContain(
			"is-warn",
		);
		expect(screen.getByRole("button", { name: /\$ ls/ })).toBeTruthy();
	});

	it("a call without a result is running only while the turn works", () => {
		const call = {
			...base,
			id: "k1",
			kind: "tool-call",
			messageId: "m",
			name: "Bash",
			input: { command: "ls" },
			status: "running",
		} as ThreadItem;
		const working = thread(
			stateWith([call], { summary: summary({ turn: "working" }) }),
		);
		expect(screen.getByRole("button").textContent).toContain("running");
		working.unmount();
		thread(stateWith([call]));
		expect(screen.getByRole("button").textContent).toContain("no result");
	});

	it("shows the previous conversation under a divider after /clear", () => {
		thread(
			stateWith([user("after")], {
				previous: {
					sessionId: "s0",
					items: [user("before one"), user("before two")],
				},
			}),
		);
		const divider = screen.getByText(
			"Earlier conversation (before /clear or /resume)",
		);
		const order = (node: Node) =>
			screen.getByText("before two").compareDocumentPosition(node);
		expect(order(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.getByText("before one")).toBeTruthy();
		expect(
			divider.compareDocumentPosition(screen.getByText("after")) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("shows a compaction divider and keeps the summary out of the messages", () => {
		const { container } = thread(
			stateWith([
				{
					...base,
					id: "p1",
					kind: "compact",
					trigger: "manual",
					preTokens: 120000,
					postTokens: 8000,
				} as ThreadItem,
			]),
		);
		expect(
			screen.getByText("Conversation compacted (manual, 120000 → 8000 tokens)"),
		).toBeTruthy();
		expect(container.querySelector(".asst-user")).toBeNull();
	});

	it("shows queued messages at the end as grey bubbles", () => {
		const { container } = thread(
			stateWith([user("first")], {
				summary: summary({ queued: ["next one"] }),
			}),
		);
		const queued = container.querySelector(".cv-queued");
		expect(queued?.textContent).toContain("next one");
		expect(queued?.textContent).toContain("queued");
	});

	it("offers older messages while there is a cursor", () => {
		const onLoadOlder = vi.fn();
		const { unmount } = thread(
			stateWith([user("x")], { olderCursor: "f:10" }),
			onLoadOlder,
		);
		fireEvent.click(
			screen.getByRole("button", { name: "Load older messages" }),
		);
		expect(onLoadOlder).toHaveBeenCalledTimes(1);
		unmount();
		thread(stateWith([user("x")], { olderCursor: null }));
		expect(
			screen.queryByRole("button", { name: "Load older messages" }),
		).toBeNull();
	});

	it("at the cap it says where older rows are instead of offering to load them", () => {
		const rows = Array.from({ length: 3_000 }, (_, i) => user(`r${i}`));
		thread(stateWith(rows, { olderCursor: "m:r0" }));
		expect(
			screen.queryByRole("button", { name: "Load older messages" }),
		).toBeNull();
		expect(
			screen.getByText(
				"The chat keeps the newest 3,000 rows. Older ones are in the terminal's history.",
			),
		).toBeTruthy();
	});

	it("says it waits for the first prompt when the thread is empty", () => {
		thread(stateWith([]));
		expect(screen.getByText("Waiting for the first prompt")).toBeTruthy();
	});

	it("rows under the earlier conversation's divider get lanes that belong to that conversation", () => {
		const notice = (id: string): ThreadItem =>
			({
				...base,
				id,
				kind: "task-notice",
				taskId: "a1",
				status: "completed",
				summary: "done",
			}) as ThreadItem;
		render(
			<LaneContext.Provider
				value={{
					terminalId: "abcdefghij",
					sessionId: "s2",
					agents: { a1: { agentId: "a1" } },
					members: [],
					Lane: Probe,
				}}
			>
				<ClaudeThread
					state={stateWith([notice("n2")], {
						sessionId: "s2",
						previous: { sessionId: "s1", items: [notice("n1")] },
					})}
					onLoadOlder={vi.fn()}
					loadingOlder={false}
				/>
			</LaneContext.Provider>,
		);
		for (const button of screen.getAllByRole("button", {
			name: "Show the agent's work",
		}))
			fireEvent.click(button);
		expect(screen.getByText("lane a1 of s1 earlier=true")).toBeTruthy();
		expect(screen.getByText("lane a1 of s2 earlier=false")).toBeTruthy();
	});

	it("rows of the earlier conversation offer no 'Show all' of the new session's transcript", () => {
		const notice = (id: string): ThreadItem =>
			({
				...base,
				id,
				kind: "task-notice",
				taskId: "a1",
				status: "completed",
				summary: "done",
			}) as ThreadItem;
		render(
			<FullContext.Provider
				value={{ terminalId: "abcdefghij", sessionId: "s2" }}
			>
				<LaneContext.Provider
					value={{
						terminalId: "abcdefghij",
						sessionId: "s2",
						agents: { a1: { agentId: "a1" } },
						members: [],
						Lane: FullProbe,
					}}
				>
					<ClaudeThread
						state={stateWith([notice("n2")], {
							sessionId: "s2",
							previous: { sessionId: "s1", items: [notice("n1")] },
						})}
						onLoadOlder={vi.fn()}
						loadingOlder={false}
					/>
				</LaneContext.Provider>
			</FullContext.Provider>,
		);
		for (const button of screen.getAllByRole("button", {
			name: "Show the agent's work",
		}))
			fireEvent.click(button);
		// both lanes sit under the new session's FullContext: the earlier one must not
		expect(
			screen.getAllByText(/^full of a1: /).map((e) => e.textContent),
		).toEqual(["full of a1: none", "full of a1: s2"]);
	});
});
