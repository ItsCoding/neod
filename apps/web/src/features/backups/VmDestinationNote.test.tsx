import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VmDestinationNote } from "./shared";

const api = vi.hoisted(() => ({
	backups: {
		destination: { query: vi.fn() },
		destinationSeen: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function renderIt() {
	return render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<VmDestinationNote />
		</QueryClientProvider>,
	);
}

describe("where VM backups go", () => {
	beforeEach(() => vi.clearAllMocks());

	it("says that they are saved encrypted in the repository, and on which share", async () => {
		api.backups.destination.query.mockResolvedValue({
			kind: "repository",
			mount: "nas",
			locked: false,
			moved: null,
		});
		renderIt();
		expect(
			await screen.findByText("Backups go to the encrypted repository"),
		).toBeTruthy();
		expect(screen.getByText(/repository on the share nas/)).toBeTruthy();
	});

	it("warns that plain folders are not encrypted and points at the repository", async () => {
		api.backups.destination.query.mockResolvedValue({
			kind: "folder",
			locked: false,
			moved: null,
		});
		renderIt();
		expect(await screen.findByText("Backups are not encrypted")).toBeTruthy();
		expect(screen.getByText(/Set up the backup repository/)).toBeTruthy();
	});

	it("shows the reason when nothing can be backed up", async () => {
		api.backups.destination.query.mockResolvedValue({
			kind: "refused",
			reason: "The state lock is configured, so nothing plain is written.",
			locked: true,
			moved: null,
		});
		renderIt();
		expect(await screen.findByText(/nothing plain is written/)).toBeTruthy();
	});

	it("shows the one-time notice of the move, and 'Got it' clears it", async () => {
		api.backups.destination.query.mockResolvedValue({
			kind: "repository",
			mount: "nas",
			locked: false,
			moved: { mount: "nas", at: 1_795_000_000_000 },
		});
		api.backups.destinationSeen.mutate.mockResolvedValue({ ok: true });
		renderIt();
		expect(
			await screen.findByText("Backups moved to the repository"),
		).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Got it" }));
		await waitFor(() =>
			expect(api.backups.destinationSeen.mutate).toHaveBeenCalled(),
		);
	});
});
