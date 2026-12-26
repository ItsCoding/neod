import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AddComputerDialog } from "./AddComputerDialog";

const mocks = vi.hoisted(() => ({ list: vi.fn(), invite: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		memory: {
			computers: { list: { query: mocks.list } },
			invite: { mutate: mocks.invite },
		},
	},
}));

describe("Add a computer", () => {
	it("keeps the command on screen when the page reads everything again", async () => {
		let made = 0;
		mocks.list.mockResolvedValue([]);
		mocks.invite.mockImplementation(async () => ({
			command: `neo-memory join ${++made}`,
			expiresAt: Date.now() + 60_000,
		}));
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<AddComputerDialog onClose={() => {}} />
			</QueryClientProvider>,
		);
		expect(await screen.findByText("neo-memory join 1")).toBeTruthy();
		await act(() => client.invalidateQueries());
		expect(screen.getByText("neo-memory join 1")).toBeTruthy();
		expect(mocks.invite).toHaveBeenCalledTimes(1);
	});
});
