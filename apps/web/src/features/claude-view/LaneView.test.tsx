import type { LaneMessage, ToolCallItem } from "@neo/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ subscribe: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: { claude: { lane: { subscribe: mocks.subscribe } } },
	},
}));

import { ToolCard } from "./cards/ToolCard";
import { LaneView } from "./LaneView";
import { type LaneApi, LaneContext } from "./lane-context";
import { forgetLanes } from "./useClaudeLane";

const S = "11111111-1111-4111-8111-111111111111";
type Handlers = {
	onData: (m: LaneMessage) => void;
	onError: (e: unknown) => void;
};
const subs: Array<{ input: unknown; handlers: Handlers }> = [];

beforeEach(() => {
	forgetLanes();
	subs.length = 0;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	mocks.subscribe.mockImplementation((input: unknown, handlers: Handlers) => {
		subs.push({ input, handlers });
		return { unsubscribe: vi.fn() };
	});
});
afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

const text = (id: string, value: string) => ({
	id,
	at: "t",
	lane: "scout1",
	kind: "assistant-text" as const,
	messageId: "m",
	text: value,
});
const snapshot = (
	extra: Partial<Extract<LaneMessage, { type: "lane-snapshot" }>> = {},
): LaneMessage => ({
	type: "lane-snapshot",
	sessionId: S,
	agentId: "scout1",
	items: [text("x1", "ok from scout")],
	todos: [],
	cutBefore: false,
	skipped: 0,
	...extra,
});

const RealLane = ({ agentId }: { agentId: string }) => (
	<LaneView agentId={agentId} />
);

function api(over: Partial<LaneApi> = {}): LaneApi {
	const value: LaneApi = {
		terminalId: "abcdefghij",
		sessionId: S,
		agents: { scout1: { agentId: "scout1", name: "scout", color: "green" } },
		members: [],
		Lane: RealLane,
		...over,
	};
	return value;
}
const withApi = (value: LaneApi, children: React.ReactNode) => (
	<QueryClientProvider client={new QueryClient()}>
		<LaneContext.Provider value={value}>{children}</LaneContext.Provider>
	</QueryClientProvider>
);

const spawn = (extra: Partial<ToolCallItem> = {}): ToolCallItem => ({
	id: "toolu_s",
	at: "t",
	lane: "main",
	kind: "tool-call",
	messageId: "m",
	name: "Agent",
	input: { description: "Scout", name: "scout" },
	status: "done",
	result: { at: "t", text: "", isError: false, truncated: false, images: 0 },
	...extra,
});

describe("an Agent card with a lane", () => {
	it("opens the agent's lane in place", async () => {
		render(
			withApi(api(), <ToolCard item={spawn({ agentId: "scout1" })} live />),
		);
		fireEvent.click(screen.getByRole("button", { name: /Agent/ }));
		expect(
			screen
				.getByRole("button", { name: "Show the agent's work" })
				.getAttribute("aria-expanded"),
		).toBe("false");
		fireEvent.click(
			screen.getByRole("button", { name: "Show the agent's work" }),
		);
		expect(mocks.subscribe).toHaveBeenCalledWith(
			{ id: "abcdefghij", sessionId: S, agentId: "scout1" },
			expect.anything(),
		);
		act(() => subs[0]?.handlers.onData(snapshot()));
		expect(await screen.findByText("ok from scout")).toBeTruthy();
		fireEvent.click(
			screen.getByRole("button", { name: "Hide the agent's work" }),
		);
		expect(screen.queryByText("ok from scout")).toBeNull();
	});

	it("says finished from the agent's meta", () => {
		render(
			withApi(
				api({ agents: { scout1: { agentId: "scout1", finished: true } } }),
				<ToolCard item={spawn({ agentId: "scout1" })} live />,
			),
		);
		expect(screen.getAllByRole("button")[0]?.textContent).toContain("finished");
	});

	it("takes the name and colour of the agent's meta, and finds a teammate's lane by name", () => {
		const { container } = render(
			withApi(
				api({
					agents: {},
					members: [
						{
							name: "scout",
							color: "blue",
							state: "idle",
							lane: "mate-session",
						},
					],
				}),
				<ToolCard item={spawn()} live />,
			),
		);
		fireEvent.click(screen.getByRole("button", { name: /Agent/ }));
		expect(container.querySelector(".cv-dot.is-blue")).not.toBeNull();
		fireEvent.click(
			screen.getByRole("button", { name: "Show the agent's work" }),
		);
		expect(mocks.subscribe).toHaveBeenCalledWith(
			{ id: "abcdefghij", sessionId: S, agentId: "mate-session" },
			expect.anything(),
		);
	});

	it("says the transcript is not there yet without an agent id", () => {
		render(withApi(api({ agents: {} }), <ToolCard item={spawn()} live />));
		fireEvent.click(screen.getByRole("button", { name: /Agent/ }));
		expect(
			screen.getByText("The agent's transcript is not there yet"),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: /agent's work/ })).toBeNull();
	});

	it("is the old card without a lane api", () => {
		render(<ToolCard item={spawn({ agentId: "scout1" })} live />);
		fireEvent.click(screen.getByRole("button", { name: /Agent/ }));
		expect(screen.queryByRole("button", { name: /agent's work/ })).toBeNull();
		expect(screen.queryByText(/transcript is not there/)).toBeNull();
	});
});

describe("LaneView", () => {
	it("shows its cut and closed notes and keeps the rows", () => {
		render(withApi(api(), <LaneView agentId="scout1" />));
		act(() => subs[0]?.handlers.onData(snapshot({ cutBefore: true })));
		expect(
			screen.getByText("Earlier steps of this agent are not shown"),
		).toBeTruthy();
		act(() =>
			subs[0]?.handlers.onData({
				type: "lane-closed",
				sessionId: S,
				agentId: "scout1",
				reason: "session-changed",
			}),
		);
		expect(
			screen.getByText("This agent belongs to the earlier conversation"),
		).toBeTruthy();
		expect(screen.getByText("ok from scout")).toBeTruthy();
	});

	it("says a transcript that is gone, shows the lane's todos and a stream error", () => {
		render(withApi(api(), <LaneView agentId="scout1" />));
		act(() =>
			subs[0]?.handlers.onData(
				snapshot({
					todos: [
						{
							content: "check echo",
							status: "in_progress",
							activeForm: "Checking echo",
						},
					],
				}),
			),
		);
		expect(screen.getByText("Checking echo")).toBeTruthy();
		vi.useFakeTimers();
		for (let i = 0; i < 3; i++) {
			act(() => subs.at(-1)?.handlers.onError(new Error("No such agent")));
			act(() => vi.advanceTimersByTime(8_000));
		}
		vi.useRealTimers();
		expect(screen.getByText("No such agent").className).toContain("cv-warn");
		act(() =>
			subs[0]?.handlers.onData({
				type: "lane-closed",
				sessionId: S,
				agentId: "scout1",
				reason: "gone",
			}),
		);
		expect(screen.getByText("The agent's transcript is gone")).toBeTruthy();
	});

	it("waits for the first step and shows nothing without a lane api", () => {
		const { container, rerender } = render(
			withApi(api(), <LaneView agentId="scout1" />),
		);
		expect(screen.getByText("Waiting for the agent's first step")).toBeTruthy();
		rerender(
			<QueryClientProvider client={new QueryClient()}>
				<LaneView agentId="scout1" />
			</QueryClientProvider>,
		);
		expect(container.querySelector(".cv-lane")).toBeNull();
	});

	it("holds no subscription while the chat view is not in front (the Terminal toggle) and keeps its rows", () => {
		const { rerender } = render(withApi(api(), <LaneView agentId="scout1" />));
		act(() => subs[0]?.handlers.onData(snapshot()));
		rerender(withApi(api({ active: false }), <LaneView agentId="scout1" />));
		expect(screen.getByText("ok from scout")).toBeTruthy();
		rerender(withApi(api({ active: true }), <LaneView agentId="scout1" />));
		expect(subs).toHaveLength(2);
		expect(screen.getByText("ok from scout")).toBeTruthy();
	});

	it("after /clear the lane keeps its rows, says it belongs to the earlier conversation and asks for nothing", () => {
		const { rerender } = render(withApi(api(), <LaneView agentId="scout1" />));
		act(() => subs[0]?.handlers.onData(snapshot()));
		rerender(
			withApi(
				api({ sessionId: "22222222-2222-4222-8222-222222222222" }),
				<LaneView agentId="scout1" />,
			),
		);
		expect(screen.getByText("ok from scout")).toBeTruthy();
		expect(
			screen.getByText("This agent belongs to the earlier conversation"),
		).toBeTruthy();
		expect(subs).toHaveLength(1);
		expect(screen.queryByText(/Open the chat view first/)).toBeNull();
	});

	it("a lane under the earlier conversation's divider is mounted fresh, and still has its rows", () => {
		const first = render(withApi(api(), <LaneView agentId="scout1" />));
		act(() => subs[0]?.handlers.onData(snapshot()));
		first.unmount();
		render(withApi(api({ earlier: true }), <LaneView agentId="scout1" />));
		expect(screen.getByText("ok from scout")).toBeTruthy();
		expect(
			screen.getByText("This agent belongs to the earlier conversation"),
		).toBeTruthy();
		expect(subs).toHaveLength(1);
	});
});
