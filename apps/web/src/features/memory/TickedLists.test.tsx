import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { TickedLists } from "./TickedLists";

const mocks = vi.hoisted(() => ({ waiting: vi.fn(), decide: vi.fn() }));
// the password dialog is its own matter: here the call goes through as after it
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (call: () => Promise<unknown>) => call(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		memory: {
			lists: {
				waiting: { query: mocks.waiting },
				decide: { mutate: mocks.decide },
			},
		},
	},
}));

describe("a list ticked with the neod command", () => {
	it("says what was ticked and is confirmed with one click", async () => {
		mocks.waiting.mockResolvedValue([
			{
				id: "l1",
				computer: "laptop",
				createdAt: 1,
				replaced: true,
				items: [
					{
						name: "garden-planner",
						label: "~/work/garden-planner · a repository",
						answer: "yes",
						older: true,
						sessions: 12,
						notes: 1,
					},
					{
						name: "pump",
						label: "~/work/pump",
						answer: "facts",
						older: false,
						sessions: 2,
						notes: 7,
					},
				],
			},
		]);
		mocks.decide.mockResolvedValue(undefined);
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<TickedLists />
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(
			await screen.findByText("Remember 2 projects from laptop?"),
		).toBeTruthy();
		// what neod has already, and what waits for the click
		expect(
			screen.getByText(/neod has the names, folders and counts/),
		).toBeTruthy();
		expect(screen.getByText(/repository address/)).toBeTruthy();
		// notes are named only where they would be imported
		expect(screen.getByText(/Only facts, from now on, 2 chats$/)).toBeTruthy();
		expect(screen.getByText("garden-planner")).toBeTruthy();
		expect(
			screen.getByText(/Yes, with older chats, 12 chats, 1 note/),
		).toBeTruthy();
		expect(screen.getByText(/imported too/)).toBeTruthy();
		expect(screen.getByText(/took the place of an earlier one/)).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Remember these" }),
		);
		await waitFor(() =>
			expect(mocks.decide).toHaveBeenCalledWith({ id: "l1", confirm: true }),
		);
	});
});
