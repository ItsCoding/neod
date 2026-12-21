import type { ApprovalsMessage, ApprovalView } from "@neo/server";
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

import { needsConfirmation, summaryOf, useApprovals } from "./useApprovals";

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

	it("an Allow on a critical card waits for the plain confirmation and sends nothing before it", async () => {
		const { result } = renderHook(() => useApprovals(T, true, "build"), {
			wrapper,
		});
		await act(() => result.current.answer(view(), { verdict: "allow" }));
		expect(api.answer).not.toHaveBeenCalled();
		expect(result.current.confirming).toMatchObject({
			summary: "Allow Bash in session build",
			command: "npm test",
		});
		await act(() => result.current.confirm());
		expect(api.answer).toHaveBeenCalledTimes(1);
		expect(api.answer.mock.calls[0]?.[0]).toMatchObject({
			id: T,
			request: "1766000000-1-0123456789ab",
			verdict: "allow",
			deviceId: expect.any(String),
			deviceLabel: expect.any(String),
		});
		expect(result.current.confirming).toBeNull();
		expect(result.current.error).toBeNull();
	});

	it("cancelling the confirmation sends nothing", async () => {
		const { result } = renderHook(() => useApprovals(T, true, "build"), {
			wrapper,
		});
		await act(() => result.current.answer(view(), { verdict: "allow" }));
		expect(result.current.confirming).not.toBeNull();
		act(() => result.current.cancel());
		expect(result.current.confirming).toBeNull();
		await act(() => result.current.confirm());
		expect(api.answer).not.toHaveBeenCalled();
	});

	it("an Always asks for the confirmation too, a Deny and an ordinary Allow go out at once", async () => {
		const { result } = renderHook(() => useApprovals(T, true, "build"), {
			wrapper,
		});
		const ordinary = view({ class: "ordinary", reasons: [] });
		await act(() =>
			result.current.answer(ordinary, { verdict: "allow", alwaysIndex: 0 }),
		);
		expect(api.answer).not.toHaveBeenCalled();
		expect(result.current.confirming).not.toBeNull();
		act(() => result.current.cancel());
		await act(() => result.current.answer(ordinary, { verdict: "allow" }));
		await act(() => result.current.answer(view(), { verdict: "deny" }));
		expect(api.answer).toHaveBeenCalledTimes(2);
		expect(result.current.confirming).toBeNull();
	});

	it("says what went wrong in the server's words, and arms with no confirmation of its own", async () => {
		api.answer.mockRejectedValueOnce(
			serverError("Already answered on Phone.", "CONFLICT"),
		);
		const { result } = renderHook(() => useApprovals(T, true, "build"), {
			wrapper,
		});
		await act(() => result.current.answer(view(), { verdict: "deny" }));
		expect(result.current.error).toBe("Already answered on Phone.");

		await act(() => result.current.arm("read-only"));
		expect(api.arm).toHaveBeenCalledTimes(1);
		expect(api.arm).toHaveBeenCalledWith({ id: T, scope: "read-only" });
		expect(result.current.confirming).toBeNull();
		expect(result.current.error).toBeNull();
	});

	it("needsConfirmation: a critical Allow and every Always, never a Deny", () => {
		const critical = view();
		const ordinary = view({ class: "ordinary", reasons: [] });
		expect(needsConfirmation(critical, { verdict: "allow" })).toBe(true);
		expect(needsConfirmation(ordinary, { verdict: "allow" })).toBe(false);
		expect(
			needsConfirmation(ordinary, { verdict: "allow", alwaysIndex: 0 }),
		).toBe(true);
		expect(needsConfirmation(critical, { verdict: "deny" })).toBe(false);
		expect(
			needsConfirmation(critical, { verdict: "deny", alwaysIndex: 0 }),
		).toBe(false);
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
