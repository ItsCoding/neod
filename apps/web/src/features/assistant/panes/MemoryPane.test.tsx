import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keptApp } from "@/test/kept-app";
import { MemoryPane } from "./MemoryPane";

const server = vi.hoisted(() => ({
	features: [] as string[],
	entries: [] as object[],
}));
const plain = {
	id: "m1",
	text: "backups go to the NAS",
	source: "manual",
	chatId: null,
	createdAt: 0,
	updatedAt: 0,
};

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: async () => server.features } },
		assistant: {
			memory: { list: { query: async () => server.entries } },
		},
	},
}));

beforeEach(() => {
	server.features = [];
	server.entries = [plain];
});

const show = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<MemoryPane openChat={() => {}} />
		</QueryClientProvider>,
	);

describe("a row that is a fact in Memory", () => {
	it("opens the fact there", async () => {
		server.features = ["memory"];
		server.entries = [{ ...plain, fact: "f-1" }];
		show();
		const link = await screen.findByRole("link", { name: "Open this fact" });
		expect(link.getAttribute("href")).toBe("/memory/facts/f-1");
	});

	it("has no link without a fact", async () => {
		server.features = ["memory"];
		show();
		await screen.findByText("backups go to the NAS");
		await screen.findByRole("link", { name: "Open in Memory" });
		expect(screen.queryByRole("link", { name: "Open this fact" })).toBeNull();
	});
});

describe("the Memory pane on a phone", () => {
	it("keeps its app mounted while a memory is written or changed", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		const queryClient = new QueryClient();
		render(
			<QueryClientProvider client={queryClient}>
				<Kept>
					<MemoryPane openChat={() => {}} />
				</Kept>
			</QueryClientProvider>,
		);
		await screen.findByText("backups go to the NAS");
		const add = screen.getByLabelText("Add a memory");
		expect(held()).toBe(false);
		await user.type(add, "half a memory");
		expect(held()).toBe(true);
		await user.clear(add);
		expect(held()).toBe(false);
		await user.click(screen.getByRole("button", { name: /Edit/ }));
		// an open row with nothing changed holds nothing
		expect(held()).toBe(false);
		await user.type(screen.getByLabelText("Edit memory"), " share");
		expect(held()).toBe(true);
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(held()).toBe(false);
		// an entry that is deleted while its row is open takes the edit with it
		await user.click(screen.getByRole("button", { name: /Edit/ }));
		await user.type(screen.getByLabelText("Edit memory"), " share");
		expect(held()).toBe(true);
		act(() => {
			queryClient.setQueriesData({}, () => []);
		});
		await waitFor(() => expect(held()).toBe(false));
	});
});
