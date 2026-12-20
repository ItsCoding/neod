import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { AssistantApiContext } from "../api";
import { FakeAssistantServer } from "../fake-api";
import { useAssistantNeeds } from "../queries";
import { exportChats } from "./export";

// The Dock badge counts the chats that need the owner. Exporting every chat must not count as seeing them.

function setup(server: FakeAssistantServer) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			<AssistantApiContext.Provider value={server}>
				{children}
			</AssistantApiContext.Provider>
		</QueryClientProvider>
	);
	return renderHook(() => useAssistantNeeds(), { wrapper });
}

describe("exporting the chats", () => {
	it("reads every chat through chats.export and leaves the badge count alone", async () => {
		const server = new FakeAssistantServer();
		// two chats need the owner: c2 (interrupted) and a failed one
		server.demo.stepLimit("c3");
		const badge = setup(server);
		await waitFor(() => expect(badge.result.current).toBe(2));
		const chats = await server.chats.list();
		server.calls.length = 0;

		const details = await act(() => exportChats(server, chats));

		expect(details).toHaveLength(chats.length);
		expect(details[0]).toHaveProperty("approvals");
		const names = server.calls.map((c) => c.name);
		expect(names.filter((n) => n === "chats.export")).toHaveLength(
			chats.length,
		);
		expect(names).not.toContain("chats.get");
		// still two, in the server's rows and on the badge
		expect(badge.result.current).toBe(2);
		expect(
			[...server.chatRows.values()].filter((c) => c.needsYou),
		).toHaveLength(2);
	});

	it("whereas opening a chat (chats.get) is seeing it and clears its mark", async () => {
		const server = new FakeAssistantServer();
		const badge = setup(server);
		await waitFor(() => expect(badge.result.current).toBe(1));
		await act(async () => {
			await server.chats.get("c2");
		});
		await waitFor(() => expect(badge.result.current).toBe(0));
	});
});
