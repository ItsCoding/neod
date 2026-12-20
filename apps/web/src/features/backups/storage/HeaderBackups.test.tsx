import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HeaderBackups } from "./HeaderBackups";

const api = vi.hoisted(() => ({
	backups: { headerBackups: { query: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function renderIt() {
	return render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<HeaderBackups timeZone="UTC" />
		</QueryClientProvider>,
	);
}

describe("disk header backups", () => {
	beforeEach(() => vi.clearAllMocks());

	it("shows nothing while there are no copies", async () => {
		api.backups.headerBackups.query.mockResolvedValue({
			where: "",
			copies: [],
		});
		renderIt();
		await waitFor(() =>
			expect(api.backups.headerBackups.query).toHaveBeenCalled(),
		);
		expect(
			screen.queryByRole("region", { name: "Disk header backups" }),
		).toBeNull();
	});

	it("lists the copies, read-only, and says what makes them", async () => {
		api.backups.headerBackups.query.mockResolvedValue({
			where: "nas/neo-luks-header",
			copies: [
				{
					name: "neo-luks-header-20261127-090503.bin.enc",
					at: 1_795_000_000_000,
					bytes: 16_777_300,
				},
			],
		});
		renderIt();
		expect(
			await screen.findByText("neo-luks-header-20261127-090503.bin.enc"),
		).toBeTruthy();
		expect(screen.getByText(/nas\/neo-luks-header/)).toBeTruthy();
		expect(screen.getByText(/sudo neo-unlock header-backup/)).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});
});
