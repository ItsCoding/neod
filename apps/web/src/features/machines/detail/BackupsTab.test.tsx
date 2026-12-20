import type { MachineDetail } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { item, summary } from "@/features/backups/test-fixtures";
import { detailOf, WIN11 } from "@/features/machines/test-fixtures";
import { BackupsTab } from "./BackupsTab";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	host: { info: { query: vi.fn() } },
	jobs: { watch: { subscribe: vi.fn() } },
	backups: {
		items: {
			get: { query: vi.fn() },
			summary: { query: vi.fn() },
			config: { query: vi.fn() },
			runNow: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const WIN: MachineDetail = {
	...detailOf({ ...WIN11, state: "stopped" }),
	disks: [],
};

const MACHINE_ITEM = item({
	id: `vm-${WIN.id}`,
	kind: "machine",
	name: WIN.name,
	group: "machines",
});

function renderTab() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<BackupsTab m={WIN} />
					</main>
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	api.host.info.query.mockResolvedValue({ timeZone: "Europe/Berlin" });
	api.backups.items.get.query.mockResolvedValue(MACHINE_ITEM);
	api.backups.items.summary.query.mockResolvedValue(summary());
	api.backups.items.config.query.mockResolvedValue({
		kind: "machine",
		encryptFirmware: false,
		excludeDisks: [],
	});
	api.backups.items.runNow.mutate.mockResolvedValue({ jobId: "j1" });
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
});

describe("Machines › Backups tab (a summary)", () => {
	it("asks for the item of the machine and shows its state and the newest backup", async () => {
		renderTab();
		expect(await screen.findByText("Protected")).toBeTruthy();
		expect(api.backups.items.get.query).toHaveBeenCalledWith({
			id: `vm-${WIN.id}`,
		});
		expect(screen.getByText(/4\.0 GB|3\.7 GiB|4 GB/)).toBeTruthy();
	});

	it("links to the item page in the Backups app", async () => {
		renderTab();
		const link = await screen.findByRole("link", { name: "Open in Backups" });
		expect(link.getAttribute("href")).toBe(
			`/backups/item/${encodeURIComponent(`vm-${WIN.id}`)}`,
		);
	});

	it("says never for a machine that was not backed up yet", async () => {
		api.backups.items.get.query.mockResolvedValue({
			...MACHINE_ITEM,
			state: "never",
			newest: null,
		});
		renderTab();
		expect(await screen.findByText("No backup yet")).toBeTruthy();
	});

	it("backs up now from the summary", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Back up now" }),
		);
		const dialog = await screen.findByRole("dialog", { name: /Back up now/ });
		await user.click(
			await within(dialog).findByRole("button", { name: "Back up" }),
		);
		await waitFor(() =>
			expect(api.backups.items.runNow.mutate).toHaveBeenCalledWith({
				id: `vm-${WIN.id}`,
			}),
		);
	});

	it("does not offer Back up now while the share is not mounted", async () => {
		api.backups.items.summary.query.mockResolvedValue(
			summary({
				repository: {
					...summary().repository,
					state: "unreachable",
				},
			}),
		);
		renderTab();
		const button = await screen.findByRole("button", { name: "Back up now" });
		await waitFor(() =>
			expect(button.getAttribute("aria-disabled")).toBe("true"),
		);
	});

	it("has no accessibility violations", async () => {
		const { container } = renderTab();
		await screen.findByText("Protected");
		expect((await axe(container)).violations).toEqual([]);
	});
});
