import type { LiveStatus, SessionSummary } from "@neo/server";
import { claudeFailedText as failedText } from "@neo/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { StatusLine, statusLabel } from "./StatusLine";

const status = (over: Partial<LiveStatus> = {}): LiveStatus => ({
	state: "idle",
	newerThanTested: false,
	ambiguous: false,
	sender: { kind: "none" },
	...over,
});
const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
	turn: "idle",
	queued: [],
	todos: {},
	usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, messages: 0 },
	contextTokens: 0,
	agents: {},
	...over,
});

describe("statusLabel with plugin events", () => {
	it("says paused for background work and stopped with the reason", () => {
		expect(
			statusLabel(status({ state: "idle", pausedForBackground: true }), null),
		).toBe("Idle, background work still running");
		expect(
			statusLabel(status({ state: "idle", failed: "rate_limit" }), null),
		).toBe("Stopped: rate limit");
		expect(failedText("weird")).toBe("error");
		expect(failedText("authentication_failed")).toBe("sign-in failed");
		expect(failedText("billing_error")).toBe("billing problem");
		expect(failedText("server_error")).toBe("server error");
		expect(failedText("max_output_tokens")).toBe("output limit reached");
		// only while idle
		expect(
			statusLabel(status({ state: "busy", failed: "rate_limit" }), null),
		).toBe("Working");
	});
});

describe("statusLabel", () => {
	it("labels every state", () => {
		expect(statusLabel(status({ state: "busy" }), null)).toBe("Working");
		expect(statusLabel(status({ state: "idle" }), null)).toBe("Idle");
		expect(
			statusLabel(
				status({ state: "waiting", waitingFor: "permission prompt" }),
				null,
			),
		).toBe("Waiting for you (permission prompt)");
		expect(statusLabel(status({ state: "none" }), null)).toBe(
			"Claude Code is not running in this session",
		);
		expect(statusLabel(status({ state: "unreachable" }), null)).toBe(
			"Machine not reachable, retrying",
		);
		expect(statusLabel(status({ state: "unreachable" }), null, "web-02")).toBe(
			"web-02 is away, retrying",
		);
		expect(
			statusLabel(status({ state: "unknown" }), summary({ turn: "working" })),
		).toBe("Working");
		expect(
			statusLabel(status({ state: "unknown" }), summary({ turn: "idle" })),
		).toBe("Idle");
		expect(
			statusLabel(status({ state: "unknown" }), summary({ turn: "unknown" })),
		).toBe("Unknown");
		expect(statusLabel(null, null)).toBe("Connecting");
	});
});

describe("StatusLine", () => {
	it("shows context, cost, mode, the version badge and the terminal button while waiting", () => {
		const onShowTerminal = vi.fn();
		render(
			<StatusLine
				status={status({
					state: "waiting",
					waitingFor: "permission prompt",
					newerThanTested: true,
					version: "9.9.9",
					ambiguous: true,
				})}
				summary={summary({
					contextTokens: 142300,
					costUSD: 1.234,
					permissionMode: "bypassPermissions",
					model: "claude-opus-5-5",
				})}
				skipped={3}
				onShowTerminal={onShowTerminal}
			/>,
		);
		expect(screen.getByText("142k context")).toBeTruthy();
		expect(screen.getByText("$1.23")).toBeTruthy();
		expect(screen.getByText("bypassPermissions")).toBeTruthy();
		expect(screen.getByText("claude-opus-5-5")).toBeTruthy();
		expect(
			screen.getByText(
				"View may be incomplete: Claude Code 9.9.9 is newer than tested",
			),
		).toBeTruthy();
		expect(
			screen.getByText(
				"Several Claude sessions in this pane, showing the newest",
			),
		).toBeTruthy();
		expect(screen.getByText("3 lines could not be read")).toBeTruthy();
		fireEvent.click(
			screen.getByRole("button", { name: "Answer in the terminal" }),
		);
		expect(onShowTerminal).toHaveBeenCalledTimes(1);
	});

	it("shows no button and no warnings while idle", () => {
		render(
			<StatusLine
				status={status()}
				summary={summary()}
				skipped={0}
				onShowTerminal={() => {}}
			/>,
		);
		expect(screen.queryByRole("button")).toBeNull();
		expect(
			screen.queryByText(/could not be read|incomplete|Several/),
		).toBeNull();
	});
});

describe("StatusLine answer button", () => {
	const line = (answerButton?: boolean) =>
		render(
			<StatusLine
				status={status({ state: "waiting", waitingFor: "permission prompt" })}
				summary={summary()}
				skipped={0}
				onShowTerminal={() => {}}
				{...(answerButton === undefined ? {} : { answerButton })}
			/>,
		);
	it("shows the terminal button while it waits, and drops it when the banner shows the wait", () => {
		const first = line();
		expect(
			screen.getByRole("button", { name: "Answer in the terminal" }),
		).toBeTruthy();
		first.unmount();
		line(false);
		expect(
			screen.queryByRole("button", { name: "Answer in the terminal" }),
		).toBeNull();
	});
});

describe("the search button", () => {
	it("shows only where the chat can search, and opens the search", () => {
		const onSearch = vi.fn();
		const { unmount } = render(
			<StatusLine
				status={status()}
				summary={summary()}
				skipped={0}
				onShowTerminal={() => {}}
			/>,
		);
		expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
		unmount();
		render(
			<StatusLine
				status={status()}
				summary={summary()}
				skipped={0}
				onShowTerminal={() => {}}
				onSearch={onSearch}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Search" }));
		expect(onSearch).toHaveBeenCalledTimes(1);
	});
});
