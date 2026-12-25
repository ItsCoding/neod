import type { CommandView, LiveStatus } from "@neo/server";
import { act, renderHook, waitFor } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	send: vi.fn(),
	cancel: vi.fn(),
	commands: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			claude: {
				send: { mutate: api.send },
				cancel: { mutate: api.cancel },
				commands: { query: api.commands },
			},
		},
	},
}));

import { blockedReason, useClaudeSend } from "./useClaudeSend";

const T = "abcdefghij";
const NOW = 1_800_000_000_000;

const status = (over: Partial<LiveStatus> = {}): LiveStatus => ({
	state: "idle",
	newerThanTested: false,
	ambiguous: false,
	sender: { kind: "mod", paused: false, modVersion: "0.2.0" },
	...over,
});
const serverError = (message: string, neoCode: string) =>
	new TRPCClientError(message, {
		result: { error: { message, code: -32603, data: { neoCode } } } as never,
	});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	for (const fn of Object.values(api)) fn.mockReset();
	api.commands.mockResolvedValue({ commands: [] });
});
afterEach(() => vi.useRealTimers());

describe("blockedReason", () => {
	it("says why sending is off, first match wins", () => {
		const none = status({ sender: { kind: "none" } });
		expect(blockedReason(none)).toBe(
			"The neod mod is not loaded in this Claude session.",
		);
		expect(
			blockedReason(status({ sender: { kind: "mod", paused: true } })),
		).toBe("Sending is paused in the terminal (/neo-resume).");
		expect(
			blockedReason(status({ state: "none", sender: { kind: "none" } })),
		).toBe("Claude Code is not running in this session.");
		// there is no unlock to wait for: a live session with a way to send is not blocked
		expect(blockedReason(status())).toBeNull();
		// working or waiting does not block: the message waits until Claude is free
		expect(blockedReason(status({ state: "busy" }))).toBeNull();
		expect(blockedReason(null)).toBe("Waiting for the session.");
	});

	it("says of a computer that is away that it is not reachable, not that a mod is missing", () => {
		expect(
			blockedReason(status({ state: "unreachable", sender: { kind: "none" } })),
		).toBe("Not reachable, retrying.");
	});

	it("does not block a session that is typed into through the terminal", () => {
		expect(blockedReason(status({ sender: { kind: "tmux" } }))).toBeNull();
	});
});

describe("useClaudeSend, typing through the terminal", () => {
	it("reads the command list of a tmux session too", async () => {
		api.commands.mockResolvedValue({
			commands: [
				{ name: "compact", description: "", source: "builtin", allowed: true },
			],
		});
		const { result } = renderHook(() =>
			useClaudeSend(T, status({ sender: { kind: "tmux" } })),
		);
		await waitFor(() => expect(result.current.commands).toHaveLength(1));
		expect(api.commands).toHaveBeenCalledWith({ id: T });
	});
});

describe("useClaudeSend", () => {
	it("is ready to send as soon as the session is known: no unlock, no confirmation", async () => {
		const { result } = renderHook(() => useClaudeSend(T, status()));
		await act(async () => {
			await Promise.resolve();
		});
		expect(result.current.blocked).toBeNull();
		expect(result.current).not.toHaveProperty("armedUntil");
		expect(result.current).not.toHaveProperty("arm");
		expect(result.current).not.toHaveProperty("disarm");
	});

	it("send turns /name args into a command and a plain text into a prompt", async () => {
		api.send.mockResolvedValue({ send: {} });
		const { result } = renderHook(() => useClaudeSend(T, status()));
		expect(await act(() => result.current.send("/model sonnet"))).toBe(true);
		expect(api.send).toHaveBeenLastCalledWith({
			id: T,
			clientId: expect.stringMatching(/^[0-9a-f-]{36}$/),
			kind: "command",
			command: "model",
			args: "sonnet",
		});
		await act(() => result.current.send("/usage"));
		expect(api.send.mock.lastCall?.[0]).not.toHaveProperty("args");
		await act(() => result.current.send("hello there"));
		expect(api.send).toHaveBeenLastCalledWith({
			id: T,
			clientId: expect.any(String),
			kind: "prompt",
			text: "hello there",
		});
		const ids = api.send.mock.calls.map(([input]) => input.clientId);
		expect(new Set(ids).size).toBe(3);
		// nothing to send, or no command name: nothing goes out
		api.send.mockClear();
		expect(await act(() => result.current.send("   "))).toBe(false);
		expect(await act(() => result.current.send("/"))).toBe(false);
		expect(api.send).not.toHaveBeenCalled();
		expect(result.current.error).toBe("Name a command after the slash.");
	});

	it("keeps one clientId across a retry after a network failure", async () => {
		api.send
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce({ send: {} });
		const { result } = renderHook(() => useClaudeSend(T, status()));
		expect(await act(() => result.current.send("hi"))).toBe(true);
		expect(api.send).toHaveBeenCalledTimes(2);
		expect(api.send.mock.calls[1]?.[0].clientId).toBe(
			api.send.mock.calls[0]?.[0].clientId,
		);
		expect(result.current.error).toBeNull();
	});

	it("shows a refusal and does not retry an answer of the server", async () => {
		api.send.mockRejectedValue(
			serverError("Not available on this network.", "FORBIDDEN"),
		);
		const { result } = renderHook(() => useClaudeSend(T, status()));
		expect(await act(() => result.current.send("hi"))).toBe(false);
		expect(api.send).toHaveBeenCalledTimes(1);
		expect(result.current.error).toBe("Not available on this network.");
	});

	it("stop sends a stop and cancel takes a message back", async () => {
		api.send.mockResolvedValue({ send: {} });
		api.cancel.mockResolvedValue({ send: {} });
		const { result } = renderHook(() =>
			useClaudeSend(T, status({ state: "busy" })),
		);
		await act(() => result.current.stop());
		expect(api.send).toHaveBeenCalledWith({
			id: T,
			clientId: expect.any(String),
			kind: "stop",
		});
		await act(() => result.current.cancel("s_abcdefghijklmnopqrstuv"));
		expect(api.cancel).toHaveBeenCalledWith({
			id: T,
			sendId: "s_abcdefghijklmnopqrstuv",
		});
		api.cancel.mockRejectedValueOnce(
			serverError("Nothing to cancel.", "NOT_FOUND"),
		);
		await act(() => result.current.cancel("s_abcdefghijklmnopqrstuv"));
		expect(result.current.error).toBe("Nothing to cancel.");
	});

	it("asks for the commands when a mod shows up, not before", async () => {
		const list: CommandView[] = [
			{ name: "usage", description: "u", source: "builtin", allowed: true },
		];
		api.commands.mockResolvedValue({ commands: list });
		const { result, rerender } = renderHook(
			({ s }: { s: LiveStatus }) => useClaudeSend(T, s),
			{ initialProps: { s: status({ sender: { kind: "none" } }) } },
		);
		await act(async () => {});
		expect(api.commands).not.toHaveBeenCalled();
		rerender({ s: status() });
		await waitFor(() => expect(result.current.commands).toEqual(list));
		expect(api.commands).toHaveBeenCalledWith({ id: T });
	});
});
