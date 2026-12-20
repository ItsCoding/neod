import type { AssistantApproval } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { meQueryKey } from "@/lib/session";
import { SUSPEND_AFTER_MS } from "@/lib/shared-subscription";
import { AssistantApiContext } from "./api";
import { FakeAssistantServer } from "./fake-api";
import { useAssistantWatch } from "./queries";

// The watch stream of the Assistant: what it does when the connection or the session fails.

function setup(server: FakeAssistantServer) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			<AssistantApiContext.Provider value={server}>
				{children}
			</AssistantApiContext.Provider>
		</QueryClientProvider>
	);
	const view = renderHook(() => useAssistantWatch(), { wrapper });
	return { ...view, invalidate };
}

const listCalls = (server: FakeAssistantServer) =>
	server.calls.filter((c) => c.name === "chats.list").length;

describe("the Assistant's watch stream", () => {
	it("tells the shell when the session is gone, as the Home attention card does", async () => {
		const server = new FakeAssistantServer();
		const { result, invalidate } = setup(server);
		await waitFor(() => expect(result.current.ready).toBe(true));
		act(() => server.failWatch({ data: { neoCode: "UNAUTHENTICATED" } }));
		expect(invalidate).toHaveBeenCalledWith({ queryKey: meQueryKey });
	});

	it("leaves the session alone for any other error (the link reconnects)", async () => {
		const server = new FakeAssistantServer();
		const { result, invalidate } = setup(server);
		await waitFor(() => expect(result.current.ready).toBe(true));
		act(() => server.failWatch(new Error("socket closed")));
		expect(invalidate).not.toHaveBeenCalledWith({ queryKey: meQueryKey });
	});

	it("reads the chat list again after a reconnect, because the server replays the slot and the cards but not the chats", async () => {
		const server = new FakeAssistantServer();
		const { result } = setup(server);
		await waitFor(() => expect(result.current.ready).toBe(true));
		const before = listCalls(server);
		// a chat changed while the stream was down
		const c3 = server.chatRows.get("c3");
		if (c3) server.chatRows.set("c3", { ...c3, title: "Renamed while away" });
		act(() => server.reconnectWatch());
		await waitFor(() => expect(listCalls(server)).toBe(before + 1));
		await waitFor(() =>
			expect(result.current.chats.c3?.title).toBe("Renamed while away"),
		);
	});

	const card = (approvalId: string): AssistantApproval => ({
		chatId: "c3",
		approvalId,
		tool: "host_shell",
		summary: "Run a command on the host?",
		risk: "shell",
		input: { command: "virsh list --all" },
	});

	it("drops the cards and the machine that closed while the stream was down, and keeps what the replay says", async () => {
		const server = new FakeAssistantServer();
		const { result } = setup(server);
		await waitFor(() => expect(result.current.ready).toBe(true));
		act(() => {
			void server.ask(card("a1"));
			server.setMachine("c3", "web01");
		});
		expect(result.current.approvals.c3?.map((a) => a.approvalId)).toEqual([
			"a1",
		]);
		expect(result.current.machines.c3).toBe("web01");
		// while the stream is down: card a1 closes, card a2 opens and the run leaves the machine
		server.dropWatch();
		server.closeApproval(card("a1"), "allow");
		void server.ask(card("a2"));
		server.setMachine("c3", null);
		expect(result.current.approvals.c3?.map((a) => a.approvalId)).toEqual([
			"a1",
		]);
		act(() => server.reconnectWatch());
		expect(result.current.approvals.c3?.map((a) => a.approvalId)).toEqual([
			"a2",
		]);
		expect(result.current.machines.c3 ?? null).toBeNull();
	});

	it("drops what closed while the tab was hidden when the stream opens again", async () => {
		let visibility: "visible" | "hidden" = "visible";
		vi.spyOn(document, "visibilityState", "get").mockImplementation(
			() => visibility,
		);
		const server = new FakeAssistantServer();
		const { result } = setup(server);
		await waitFor(() => expect(result.current.ready).toBe(true));
		act(() => {
			void server.ask(card("a1"));
		});
		expect(result.current.approvals.c3?.map((a) => a.approvalId)).toEqual([
			"a1",
		]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		visibility = "hidden";
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
			vi.advanceTimersByTime(SUSPEND_AFTER_MS);
		});
		// the owner answers a1 on the phone and the run asks for a2; this tab hears none of it
		server.closeApproval(card("a1"), "allow");
		void server.ask(card("a2"));
		visibility = "visible";
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(result.current.approvals.c3?.map((a) => a.approvalId)).toEqual([
			"a2",
		]);
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps the machine that the replay repeats", async () => {
		const server = new FakeAssistantServer();
		const { result } = setup(server);
		await waitFor(() => expect(result.current.ready).toBe(true));
		act(() => {
			server.setMachine("c3", "web01");
		});
		server.dropWatch();
		act(() => server.reconnectWatch());
		expect(result.current.machines.c3).toBe("web01");
	});
});
