import type {
	LaneMessage,
	SnapshotMessage,
	ThreadItem,
	ViewMessage,
} from "@neo/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ watch: vi.fn(), lane: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			claude: {
				watch: { subscribe: mocks.watch },
				lane: { subscribe: mocks.lane },
				history: { query: vi.fn() },
			},
		},
	},
}));
vi.mock("./useClaudeSend", () => ({
	useClaudeSend: () => ({
		armedUntil: null,
		refreshArmed: () => {},
		arm: async () => {},
		disarm: async () => {},
		send: async () => true,
		stop: async () => true,
		cancel: async () => {},
		commands: [],
		blocked: null,
		error: null,
	}),
}));
vi.mock("./approvals/useApprovals", () => ({
	useApprovals: () => ({ message: null, error: null }),
}));
vi.mock("./approvals/ApprovalDock", () => ({ ApprovalDock: () => null }));
vi.mock("./approvals/ArmSwitch", () => ({ ArmSwitch: () => null }));
vi.mock("./Composer", () => ({ Composer: () => null }));
vi.mock("./UnlockBar", () => ({ UnlockBar: () => null }));

import { ClaudeChatView } from "./ClaudeChatView";

const S = "33333333-3333-4333-8333-333333333333";
const SCOUT = "44444444-4444-4444-8444-444444444444";
type WatchHandlers = {
	onData: (m: ViewMessage) => void;
	onError: (e: unknown) => void;
};
type LaneHandlers = {
	onData: (m: LaneMessage) => void;
	onError: (e: unknown) => void;
};
const watches: WatchHandlers[] = [];
const lanes: Array<{ input: unknown; handlers: LaneHandlers }> = [];

beforeEach(() => {
	watches.length = 0;
	lanes.length = 0;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	mocks.watch.mockImplementation((_input: unknown, handlers: WatchHandlers) => {
		watches.push(handlers);
		return { unsubscribe: vi.fn() };
	});
	mocks.lane.mockImplementation((input: unknown, handlers: LaneHandlers) => {
		lanes.push({ input, handlers });
		return { unsubscribe: vi.fn() };
	});
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	localStorage.clear();
});

const base = { at: "t", lane: "main" } as const;
const spawn: ThreadItem = {
	...base,
	id: "toolu_spawn_scout",
	kind: "tool-call",
	messageId: "m1",
	name: "Agent",
	input: { description: "scout teammate", name: "scout" },
	status: "done",
	result: {
		at: "t",
		text: "Spawned.",
		isError: false,
		truncated: false,
		images: 0,
		view: { name: "scout", color: "blue" },
	},
} as ThreadItem;

const snapshot: SnapshotMessage = {
	type: "snapshot",
	sessionId: S,
	status: {
		state: "idle",
		newerThanTested: false,
		ambiguous: false,
		sender: { kind: "none" },
	},
	summary: {
		turn: "idle",
		queued: [],
		todos: {},
		usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, messages: 0 },
		contextTokens: 0,
		agents: {},
	},
	items: [spawn],
	olderCursor: null,
	skipped: 0,
	crew: {
		team: {
			name: "session-33333333",
			members: [
				{
					name: "scout",
					color: "blue",
					state: "waiting",
					waitingFor: "permission prompt",
					lane: SCOUT,
				},
				{ name: "critic", color: "green", state: "idle" },
			],
		},
		tasks: [
			{
				id: "1",
				subject: "say ok",
				status: "completed",
				owner: "scout",
				blockedBy: [],
			},
			{
				id: "2",
				subject: "say done",
				status: "in_progress",
				activeForm: "Saying done",
				blockedBy: [],
			},
			{ id: "3", subject: "check", status: "pending", blockedBy: ["2"] },
		],
		needs: [
			{
				id: "mate-waiting:scout",
				kind: "teammate-waiting",
				who: "scout",
				color: "blue",
				detail: "permission prompt",
				agentId: SCOUT,
				since: 1,
			},
		],
	},
};

const laneSnapshot = (): LaneMessage => ({
	type: "lane-snapshot",
	sessionId: S,
	agentId: SCOUT,
	items: [
		{
			id: "x1",
			at: "t",
			lane: SCOUT,
			kind: "assistant-text",
			messageId: "m",
			text: "ok from scout",
		},
	],
	todos: [],
	cutBefore: false,
	skipped: 0,
});

function view() {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<ClaudeChatView terminalId="abcdefghij" onShowTerminal={() => {}} />
		</QueryClientProvider>,
	);
}

describe("ClaudeChatView with a team", () => {
	it("shows the banner, the team, the tasks and opens the same lane from the strip and from the card", async () => {
		view();
		act(() => watches[0]?.onData(snapshot));
		expect(
			screen.getByText("scout waits for you (permission prompt)"),
		).toBeTruthy();
		const team = screen.getByRole("region", { name: "Team" });
		expect(within(team).getByText("scout")).toBeTruthy();
		expect(within(team).getByText("critic")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: /Tasks: 1 of 3 done/ }),
		).toBeTruthy();
		// the strip's lane
		fireEvent.click(within(team).getByRole("button", { name: /scout/ }));
		expect(lanes[0]?.input).toEqual({
			id: "abcdefghij",
			sessionId: S,
			agentId: SCOUT,
		});
		act(() => lanes[0]?.handlers.onData(laneSnapshot()));
		expect(await screen.findByText("ok from scout")).toBeTruthy();
		fireEvent.click(within(team).getByRole("button", { name: "Close" }));
		expect(screen.queryByText("ok from scout")).toBeNull();
		// the Agent card's lane: the same agent, found by the teammate's name
		fireEvent.click(screen.getByRole("button", { name: /Agent/ }));
		fireEvent.click(
			screen.getByRole("button", { name: "Show the agent's work" }),
		);
		const second = lanes[lanes.length - 1];
		expect(second?.input).toEqual({
			id: "abcdefghij",
			sessionId: S,
			agentId: SCOUT,
		});
		act(() => second?.handlers.onData(laneSnapshot()));
		expect(await screen.findByText("ok from scout")).toBeTruthy();
	});

	it("dismissing the banner's notice brings nothing else down", () => {
		view();
		act(() => watches[0]?.onData(snapshot));
		fireEvent.click(
			screen.getByRole("button", {
				name: "Dismiss: scout waits for you (permission prompt)",
			}),
		);
		expect(
			screen.queryByText("scout waits for you (permission prompt)"),
		).toBeNull();
		expect(
			screen.getByRole("button", { name: /Tasks: 1 of 3 done/ }),
		).toBeTruthy();
	});

	it("a crew message updates the strips", () => {
		view();
		act(() => watches[0]?.onData(snapshot));
		act(() =>
			watches[0]?.onData({
				type: "crew",
				sessionId: S,
				crew: {
					...snapshot.crew,
					needs: [],
					tasks: snapshot.crew.tasks.map((t) => ({
						...t,
						status: "completed" as const,
					})),
				},
			}),
		);
		expect(
			screen.getByRole("button", { name: /Tasks: 3 of 3 done/ }),
		).toBeTruthy();
		expect(
			screen.queryByText("scout waits for you (permission prompt)"),
		).toBeNull();
	});
});
