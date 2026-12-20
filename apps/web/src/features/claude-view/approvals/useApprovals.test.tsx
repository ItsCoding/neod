import type { ApprovalsMessage, ApprovalView } from "@neo/server";
import { CONFIRM_MESSAGE } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	subscribe: vi.fn(),
	arm: vi.fn(),
	disarm: vi.fn(),
	answer: vi.fn(),
	requestConfirm: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			claude: {
				approvals: {
					watch: { subscribe: api.subscribe },
					arm: { mutate: api.arm },
					disarm: { mutate: api.disarm },
					answer: { mutate: api.answer },
				},
			},
		},
	},
}));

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

import { summaryOf, useApprovals } from "./useApprovals";

const T = "abcdefghij";
const serverError = (message: string, neoCode: string) =>
	new TRPCClientError(message, {
		result: { error: { message, code: -32603, data: { neoCode } } } as never,
	});

const view = (over: Partial<ApprovalView> = {}): ApprovalView => ({
	id: "1766000000-1-0123456789ab",
	terminalId: T,
	claudeSession: "11111111-1111-4111-8111-111111111111",
	event: "PermissionRequest",
	kind: "tool",
	tool: "Bash",
	receivedAt: 1,
	deadline: 2,
	state: "pending",
	class: "critical",
	reasons: ["bash"],
	display: {
		type: "bash",
		command: { text: "npm test", hidden: 0, nonAscii: false },
		background: false,
	},
	suggestions: [],
	...over,
});

const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider client={new QueryClient()}>
		{children}
	</QueryClientProvider>
);

type Handlers = {
	onData: (m: ApprovalsMessage) => void;
	onError: (e: unknown) => void;
};
let handlers: Handlers | undefined;
const unsubscribe = vi.fn();

beforeEach(() => {
	for (const fn of Object.values(api)) fn.mockReset();
	unsubscribe.mockReset();
	handlers = undefined;
	api.subscribe.mockImplementation((_input: unknown, h: Handlers) => {
		handlers = h;
		return { unsubscribe };
	});
	api.arm.mockResolvedValue({ ok: true });
	api.answer.mockResolvedValue({ outcome: "delivered" });
});
afterEach(() => vi.restoreAllMocks());

describe("useApprovals", () => {
	it("watches while enabled and keeps the last message", async () => {
		const { result, rerender, unmount } = renderHook(
			({ on }) => useApprovals(T, on, "build"),
			{ wrapper, initialProps: { on: true } },
		);
		expect(api.subscribe.mock.calls[0]?.[0]).toEqual({ id: T });
		const message: ApprovalsMessage = {
			type: "approvals",
			arm: null,
			requests: [view()],
			answeredToolUses: [],
		};
		act(() => handlers?.onData(message));
		expect(result.current.message).toEqual(message);
		rerender({ on: false });
		expect(unsubscribe).toHaveBeenCalled();
		unmount();
	});

	it("an Allow on a critical card goes through the confirm dialog", async () => {
		api.answer
			.mockRejectedValueOnce(serverError(CONFIRM_MESSAGE, "FORBIDDEN"))
			.mockResolvedValueOnce({ outcome: "delivered" });
		const { result } = renderHook(() => useApprovals(T, true, "build"), {
			wrapper,
		});
		await act(() => result.current.answer(view(), { verdict: "allow" }));
		expect(api.requestConfirm).toHaveBeenCalledWith({
			summary: ["Allow Bash in session build"],
		});
		expect(api.answer).toHaveBeenCalledTimes(2);
		expect(api.answer.mock.calls[1]?.[0]).toMatchObject({
			id: T,
			request: "1766000000-1-0123456789ab",
			verdict: "allow",
			deviceId: expect.any(String),
			deviceLabel: expect.any(String),
		});
		expect(result.current.error).toBeNull();
	});

	it("says what went wrong in the server's words, and arms through a confirmation", async () => {
		api.answer.mockRejectedValueOnce(
			serverError("Already answered on Phone.", "CONFLICT"),
		);
		const { result } = renderHook(() => useApprovals(T, true, "build"), {
			wrapper,
		});
		await act(() => result.current.answer(view(), { verdict: "deny" }));
		expect(result.current.error).toBe("Already answered on Phone.");

		api.arm
			.mockRejectedValueOnce(serverError(CONFIRM_MESSAGE, "FORBIDDEN"))
			.mockResolvedValueOnce({ ok: true });
		await act(() => result.current.arm("read-only"));
		await waitFor(() => expect(api.arm).toHaveBeenCalledTimes(2));
		expect(api.arm.mock.calls[0]?.[0]).toEqual({ id: T, scope: "read-only" });
		expect(api.requestConfirm.mock.calls[0]?.[0].summary[0]).toContain(
			"read-only tools",
		);
		expect(result.current.error).toBeNull();
	});

	it("tells the send hook after an answer or an arm went through, not after a refusal", async () => {
		const onConfirmed = vi.fn();
		const { result } = renderHook(
			() => useApprovals(T, true, "build", onConfirmed),
			{ wrapper },
		);
		await act(() => result.current.answer(view(), { verdict: "allow" }));
		expect(onConfirmed).toHaveBeenCalledTimes(1);
		await act(() => result.current.arm("all"));
		expect(onConfirmed).toHaveBeenCalledTimes(2);
		api.answer.mockRejectedValueOnce(
			serverError("Already answered on Phone.", "CONFLICT"),
		);
		await act(() => result.current.answer(view(), { verdict: "deny" }));
		expect(onConfirmed).toHaveBeenCalledTimes(2);
	});

	it("names the suggestion in the line of the confirm dialog", () => {
		const request = view({
			suggestions: [
				{
					index: 1,
					type: "setMode",
					label: "Allow everything for this session",
					bypass: true,
				},
			],
		});
		expect(
			summaryOf(request, { verdict: "allow", alwaysIndex: 1 }, "build"),
		).toBe(
			"Allow Bash in session build, and: Allow everything for this session",
		);
		expect(
			summaryOf(view({ kind: "question" }), { verdict: "deny" }, "build"),
		).toBe("Deny a question in session build");
	});
});
