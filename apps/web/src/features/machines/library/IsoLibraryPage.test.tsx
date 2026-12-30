import type { IsoImage } from "@neo/shared";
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
import { SEED_MACHINES } from "@/features/machines/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { IsoLibraryPage } from "./IsoLibraryPage";

const GIB = 1024 ** 3;

/** Six images, as the click dummy's library shows them. */
const SIX: IsoImage[] = [
	{
		name: "debian-13.1.0-amd64-netinst.iso",
		pool: "neo-iso",
		folder: null,
		sizeBytes: 0.7 * GIB,
		kind: "installer",
		addedAt: 1_700_000_000_000,
		usedBy: [],
	},
	{
		name: "Win11_24H2_English_x64.iso",
		pool: "neo-iso",
		folder: null,
		sizeBytes: 6 * GIB,
		kind: "installer",
		addedAt: 1_700_000_000_000,
		usedBy: [{ machine: "win11-desktop", how: "source" }],
	},
	{
		name: "virtio-win-0.1.266.iso",
		pool: "neo-iso",
		folder: null,
		sizeBytes: 0.7 * GIB,
		kind: "drivers",
		addedAt: 1_700_000_000_000,
		usedBy: [{ machine: "win11-desktop", how: "attached" }],
	},
	{
		name: "haos_ova-14.0.qcow2.xz",
		pool: "neo-iso",
		folder: null,
		sizeBytes: 1.2 * GIB,
		kind: "disk-image",
		addedAt: 1_700_000_000_000,
		usedBy: [{ machine: "haos", how: "source" }],
	},
	{
		name: "ubuntu-24.04-live-server.iso",
		pool: "neo-iso",
		folder: null,
		sizeBytes: 2.6 * GIB,
		kind: "installer",
		addedAt: null,
		usedBy: [],
	},
	{
		name: "rescue-tools.iso",
		pool: "neo-iso",
		folder: null,
		sizeBytes: 0.4 * GIB,
		kind: "other",
		addedAt: null,
		usedBy: [],
	},
];

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	isoList: vi.fn(),
	isoDelete: vi.fn(),
	cdromSet: vi.fn(),
	watch: vi.fn(),
	hostInfo: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
			cdrom: { set: { mutate: mocks.cdromSet } },
		},
		iso: {
			list: { query: mocks.isoList },
			delete: { mutate: mocks.isoDelete },
		},
		host: { info: { query: mocks.hostInfo } },
	},
}));

function renderLibrary() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<IsoLibraryPage />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/machines/library"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mockViewport(true);
	mocks.list.mockReset().mockResolvedValue(SEED_MACHINES);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.isoList.mockReset().mockResolvedValue(SIX);
	mocks.isoDelete.mockReset().mockResolvedValue({ ok: true });
	mocks.cdromSet.mockReset().mockResolvedValue({ ok: true });
	mocks.hostInfo.mockReset().mockResolvedValue({
		hostname: "neo-host",
		os: "Debian",
		timeZone: "Europe/Berlin",
	});
});

describe("IsoLibraryPage", () => {
	it("lists the ISO files with used-by chips; the disk image has a tab of its own", async () => {
		renderLibrary();
		const table = await screen.findByRole("table");
		for (const image of SIX.filter((i) => i.kind !== "disk-image")) {
			expect(within(table).getByText(image.name)).toBeTruthy();
		}
		expect(within(table).queryByText("haos_ova-14.0.qcow2.xz")).toBeNull();
		expect(screen.getByRole("tab", { name: /Disk images/ })).toBeTruthy();
		expect(
			within(table).getAllByText("win11-desktop").length,
		).toBeGreaterThanOrEqual(2);
		expect(within(table).getAllByText("Not in use")).toHaveLength(3);
	});

	it("URL and NAS tabs are absent without their features", async () => {
		const user = userEvent.setup();
		renderLibrary();
		await screen.findByRole("table");
		expect(screen.queryByRole("tab", { name: /URL|NAS/ })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Add image" }));
		const dialog = await screen.findByRole("dialog", { name: "Add image" });
		expect(within(dialog).queryByRole("tab")).toBeNull();
		expect(within(dialog).queryByText(/From URL|NAS/)).toBeNull();
	});

	it("an image on the NAS is marked, can be attached from where it is, and has no delete", async () => {
		const user = userEvent.setup();
		mocks.isoList.mockResolvedValue([
			{
				name: "nas-tools.iso",
				pool: "neo-nas",
				sizeBytes: 0.3 * GIB,
				kind: "installer",
				addedAt: null,
				usedBy: [],
			},
		]);
		renderLibrary();
		const table = await screen.findByRole("table");
		expect(within(table).getAllByText(/on the NAS/).length).toBeGreaterThan(0);
		expect(
			within(table).queryByRole("button", { name: "More actions" }),
		).toBeNull();
		expect(
			within(table).queryByRole("link", { name: "Create machine" }),
		).toBeNull();
		await user.click(within(table).getByRole("button", { name: "Attach" }));
		await screen.findByRole("dialog", { name: "Attach image" });
	});

	it("attach calls cdrom.set for the chosen machine", async () => {
		const user = userEvent.setup();
		renderLibrary();
		await screen.findByRole("table");
		await user.click(
			screen.getAllByRole("button", { name: "Attach" })[0] as HTMLElement,
		);
		const dialog = await screen.findByRole("dialog", { name: "Attach image" });
		await user.selectOptions(
			within(dialog).getByRole("combobox"),
			"win11-desktop",
		);
		await user.click(within(dialog).getByRole("button", { name: "Attach" }));
		await waitFor(() => expect(mocks.cdromSet).toHaveBeenCalledTimes(1));
		expect(mocks.cdromSet).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "win11-desktop",
				image: { pool: "neo-iso", volume: "debian-13.1.0-amd64-netinst.iso" },
				opId: expect.any(String),
			}),
		);
	});

	it("delete conflict message is shown", async () => {
		const user = userEvent.setup();
		isoDeleteConflict();
		renderLibrary();
		const table = await screen.findByRole("table");
		await user.click(
			within(table).getAllByRole("button", {
				name: "More actions",
			})[0] as HTMLElement,
		);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		const dialog = await screen.findByRole("dialog", {
			name: /Delete debian-13/,
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Delete image" }),
		);
		expect(
			await within(dialog).findByText(
				"The image is attached to a running machine.",
			),
		).toBeTruthy();
	});

	it("a failed library says so instead of showing an empty library", async () => {
		mocks.isoList.mockRejectedValue(new Error("The host did not answer."));
		renderLibrary();
		expect(await screen.findByText("Could not load the library")).toBeTruthy();
		expect(screen.queryByText("The library is empty")).toBeNull();
	});

	it("has no accessibility violations", async () => {
		renderLibrary();
		await screen.findByRole("table");
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

function isoDeleteConflict() {
	mocks.isoDelete.mockRejectedValue(
		trpcError("The image is attached to a running machine.", "CONFLICT"),
	);
}
