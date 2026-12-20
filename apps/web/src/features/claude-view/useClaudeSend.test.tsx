import type { CommandView, LiveStatus } from "@neo/server";
import { CONFIRM_MESSAGE } from "@neo/shared";
import { act, renderHook, waitFor } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	armed: vi.fn(),
	arm: vi.fn(),
	disarm: vi.fn(),
	send: vi.fn(),
	cancel: vi.fn(),
	commands: vi.fn(),
	requestConfirm: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			claude: {
				armed: { query: api.armed },
				arm: { mutate: api.arm },
				disarm: { mutate: api.disarm },
				send: { mutate: api.send },
				cancel: { mutate: api.cancel },
				commands: { query: api.commands },
			},
		},
	},
}));

// The real hook opens a dialog; here the confirmation is a spy that resolves, with the same retry rule.
vi.mock("@/features/auth/ConfirmDialog", async () => {
	const { isConfirmRequired } = await import("@/lib/errors");
	class ConfirmCancelledError extends Error {}
	return {
		ConfirmCancelledError,
		useRetryAfterConfirm:
			() => async (run: () => Promise<unknown>, options: unknown) => {
				try {
					return await run();
				} catch (cause) {
					if (!isConfirmRequired(cause)) throw cause;
					await api.requestConfirm(options);
					return run();
				}
			},
	};
});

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
const confirmRequired = () => serverError(CONFIRM_MESSAGE, "FORBIDDEN");

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	for (const fn of Object.values(api)) fn.mockReset();
	api.armed.mockResolvedValue({ armedUntil: null });
	api.commands.mockResolvedValue({ commands: [] });
});
afterEach(() => vi.useRealTimers());

describe("blockedReason", () => {
	it("says why sending is off, first match wins", () => {
		const none = status({ sender: { kind: "none" } });
		expect(blockedReason(none, NOW + 1)).toBe(
			"The neod mod is not loaded in this Claude session.",
		);
		expect(
			blockedReason(status({ sender: { kind: "mod", paused: true } }), NOW + 1),
		).toBe("Sending is paused in the terminal (/neo-resume).");
		expect(blockedReason(status(), null)).toBe("Unlock to send.");
		expect(
			blockedReason(status({ state: "none", sender: { kind: "none" } }), null),
		).toBe("Claude Code is not running in this session.");
		expect(blockedReason(status(), NOW + 1)).toBeNull();
		// working or waiting does not block: the message waits until Claude is free
		expect(blockedReason(status({ state: "busy" }), NOW + 1)).toBeNull();
		expect(blockedReason(null, NOW + 1)).toBe("Waiting for the session.");
	});

	it("does not block a session that is typed into through the terminal", () => {
		const typed = status({ sender: { kind: "tmux" } });
		expect(blockedReason(typed, NOW + 1)).toBeNull();
		// the unlock and a missing session still block it
		expect(blockedReason(typed, null)).toBe("Unlock to send.");
		expect(
			blockedReason(
				status({ state: "none", sender: { kind: "none" } }),
				NOW + 1,
			),
		).toBe("Claude Code is not running in this session.");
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
	it("reads the unlock of the session, and the unlock ends by itself", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		vi.setSystemTime(NOW);
		api.armed.mockResolvedValue({ armedUntil: NOW + 5_000 });
		const { result } = renderHook(() => useClaudeSend(T, status()));
		await act(async () => {
			await Promise.resolve();
		});
		expect(result.current.armedUntil).toBe(NOW + 5_000);
		expect(result.current.blocked).toBeNull();
		act(() => {
			vi.setSystemTime(NOW + 5_001);
			vi.advanceTimersByTime(1_000);
		});
		expect(result.current.armedUntil).toBeNull();
		expect(result.current.blocked).toBe("Unlock to send.");
	});

	it("refreshArmed reads the unlock again, for a window an approval confirmation opened", async () => {
		const { result } = renderHook(() => useClaudeSend(T, status()));
		await act(async () => {
			await Promise.resolve();
		});
		expect(result.current.armedUntil).toBeNull();
		api.armed.mockResolvedValue({ armedUntil: NOW + 120_000 });
		await act(async () => {
			result.current.refreshArmed();
			await Promise.resolve();
		});
		await waitFor(() => expect(result.current.armedUntil).toBe(NOW + 120_000));
	});

	it("arm asks for the confirmation and keeps the end time", async () => {
		api.arm
			.mockRejectedValueOnce(confirmRequired())
			.mockResolvedValueOnce({ armedUntil: NOW + 600_000 });
		api.requestConfirm.mockResolvedValue(undefined);
		const { result } = renderHook(() => useClaudeSend(T, status()));
		await act(() => result.current.arm());
		expect(api.requestConfirm).toHaveBeenCalledWith({
			summary: ["Send to Claude Code in this session for 10 minutes"],
		});
		expect(api.arm).toHaveBeenCalledTimes(2);
		expect(api.arm).toHaveBeenCalledWith({ id: T });
		expect(result.current.armedUntil).toBe(NOW + 600_000);
		expect(result.current.blocked).toBeNull();
		await act(() => result.current.disarm());
		expect(result.current.armedUntil).toBeNull();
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
		api.armed.mockResolvedValue({ armedUntil: NOW + 5_000 });
		api.send.mockRejectedValue(
			serverError("Unlock sending first.", "FORBIDDEN"),
		);
		const { result } = renderHook(() => useClaudeSend(T, status()));
		await waitFor(() => expect(result.current.armedUntil).not.toBeNull());
		expect(await act(() => result.current.send("hi"))).toBe(false);
		expect(api.send).toHaveBeenCalledTimes(1);
		expect(result.current.error).toBe("Unlock sending first.");
		// the server says the unlock is over: so does the hook
		expect(result.current.armedUntil).toBeNull();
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
