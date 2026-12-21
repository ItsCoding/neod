import {
	EMPTY_STORAGE_LAYOUT,
	type StorageLayout,
	type UsedFolder,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { FIXED_TEXT } from "./folders";
import { WherePage } from "./WherePage";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	storage: {
		layout: {
			get: { query: vi.fn() },
			set: { mutate: vi.fn() },
		},
		where: { list: { query: vi.fn() } },
		mounts: { browse: { query: vi.fn() }, list: { query: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const LAYOUT: StorageLayout = {
	...EMPTY_STORAGE_LAYOUT,
	neoShare: "nas",
	homeShare: "private",
	labels: { nas: "neo", private: "Personal" },
	boxFolders: { local: "neo-host" },
};

const folder = (over: Partial<UsedFolder>): UsedFolder => ({
	path: "/var/lib/neo",
	kind: "neod",
	purpose: "neod's database, key, jobs and state",
	users: [],
	backedUp: "yes",
	sizeBytes: null,
	sizeAt: null,
	fixed: true,
	...over,
});

const FOLDERS: UsedFolder[] = [
	folder({}),
	folder({
		path: "/mnt/neo/nas/neo-host/backups",
		purpose: "Backups of this server",
		users: [{ type: "backup", name: "vms", refs: [] }],
		backedUp: "partly",
		sizeBytes: 2_000_000_000,
		sizeAt: Date.now() - 3_600_000,
		fixed: false,
	}),
	folder({
		path: "/home/user",
		kind: "yours",
		purpose: "The home folder of the login user",
		backedUp: "no",
		fixed: false,
	}),
	folder({
		path: "/mnt/neo/private",
		kind: "yours",
		purpose: "The Home share: your files on the NAS",
		backedUp: "no",
		fixed: false,
	}),
	folder({
		path: "/srv/stacks/kiwix",
		kind: "apps",
		purpose: "The project files of the Docker stacks",
		users: [{ type: "stack", name: "kiwix", refs: [] }],
		backedUp: "unknown",
		fixed: false,
	}),
];

function wrap(ui: ReactNode) {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/",
				component: () => ui,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/disk/$rest",
				component: () => <p>other disk page</p>,
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mockViewport(true);
	api.storage.layout.get.query.mockResolvedValue(LAYOUT);
	api.storage.where.list.query.mockResolvedValue(FOLDERS);
	api.storage.mounts.browse.query.mockResolvedValue([]);
	api.storage.mounts.list.query.mockResolvedValue([
		{ spec: { name: "nas" } },
		{ spec: { name: "private" } },
	]);
	api.storage.mounts.list.query.mockResolvedValue([
		{ spec: { name: "nas" } },
		{ spec: { name: "private" } },
	]);
	api.storage.layout.set.mutate.mockReset();
	api.storage.layout.set.mutate.mockImplementation(async (next) => next);
	api.features.list.query.mockResolvedValue(["home", "settings.storage"]);
});

describe("Where things are", () => {
	it("shows one table per kind, in the order of the rule, with the fixed places flagged", async () => {
		wrap(<WherePage />);
		expect(
			await screen.findByRole("heading", { level: 3, name: "Yours" }),
		).toBeTruthy();
		const headings = screen
			.getAllByRole("heading", { level: 3 })
			.map((h) => h.textContent);
		expect(headings).toEqual(["Yours", "Apps", "neod"]);
		expect(screen.getByText("/mnt/neo/nas/neo-host/backups")).toBeTruthy();
		expect(screen.getByText("/srv/stacks/kiwix")).toBeTruthy();
		// one fixed place in the list is flagged with its text
		expect(screen.getAllByText("Fixed place").length).toBe(1);
		expect(screen.getByText(FIXED_TEXT)).toBeTruthy();
	});

	it("says not scanned yet without a scan, and shows the size and its date of a scanned folder", async () => {
		wrap(<WherePage />);
		await screen.findByText("/mnt/neo/nas/neo-host/backups");
		// four folders were not in a scan: /var/lib/neo, /home/user, /mnt/neo/private and /srv/stacks/kiwix
		expect(screen.getAllByText("Not scanned yet").length).toBe(4);
		expect(screen.getByText("2 GB")).toBeTruthy();
		expect(screen.getByText(/^1 hour ago$/)).toBeTruthy();
	});

	it("shows who uses a folder and whether the backup holds it", async () => {
		wrap(<WherePage />);
		await screen.findByText("/mnt/neo/nas/neo-host/backups");
		const row = screen.getByText("/mnt/neo/nas/neo-host/backups").closest("tr");
		expect(row).toBeTruthy();
		expect(within(row as HTMLElement).getByText("Backup: vms")).toBeTruthy();
		expect(within(row as HTMLElement).getByText("Partly")).toBeTruthy();
		const kiwix = screen.getByText("/srv/stacks/kiwix").closest("tr");
		expect(within(kiwix as HTMLElement).getByText("Stack: kiwix")).toBeTruthy();
		expect(within(kiwix as HTMLElement).getByText("Not known")).toBeTruthy();
	});

	it("names the Home share's root by the display name of its share, and a folder by its last part", async () => {
		wrap(<WherePage />);
		expect(await screen.findByText("Personal")).toBeTruthy();
		// a folder is named by its last part; the path column has the whole path
		expect(screen.getByText("backups")).toBeTruthy();
		expect(screen.getByText("/mnt/neo/nas/neo-host/backups")).toBeTruthy();
	});

	it("offers a copy button for each path", async () => {
		wrap(<WherePage />);
		await screen.findByText("/mnt/neo/nas/neo-host/backups");
		expect(
			screen.getByRole("button", { name: "Copy path /home/user" }),
		).toBeTruthy();
	});
});

describe("box folder", () => {
	it("can be renamed while its folder on the neo share is empty, and sends the layout with the new name", async () => {
		const user = userEvent.setup();
		wrap(<WherePage />);
		const input = await screen.findByLabelText("Folder name");
		await waitFor(() =>
			expect((input as HTMLInputElement).disabled).toBe(false),
		);
		await user.clear(input);
		await user.type(input, "nas-box");
		await user.click(screen.getByRole("button", { name: "Save folder name" }));
		await waitFor(() =>
			expect(api.storage.layout.set.mutate).toHaveBeenCalledWith({
				...LAYOUT,
				boxFolders: { local: "nas-box" },
			}),
		);
	});

	it("the card names the share by its display name and the box folder", async () => {
		wrap(<WherePage />);
		expect(await screen.findByText("neo · neo-host")).toBeTruthy();
	});

	it("is read only when files are in it", async () => {
		api.storage.mounts.browse.query.mockImplementation(
			async ({ rel }: { rel: string }) =>
				rel === ""
					? [{ name: "neo-host", dir: true, sizeBytes: null }]
					: [{ name: "backups", dir: true, sizeBytes: null }],
		);
		wrap(<WherePage />);
		expect(
			await screen.findByText(
				"Files are in this folder, so its name stays as it is.",
			),
		).toBeTruthy();
		expect(
			(screen.getByLabelText("Folder name") as HTMLInputElement).disabled,
		).toBe(true);
		expect(
			screen.queryByRole("button", { name: "Save folder name" }),
		).toBeNull();
	});

	it("is read only with the reason when the share cannot be read", async () => {
		api.storage.mounts.browse.query.mockRejectedValue(new Error("not mounted"));
		wrap(<WherePage />);
		expect(
			await screen.findByText(/The share cannot be read now/),
		).toBeTruthy();
		expect(
			(screen.getByLabelText("Folder name") as HTMLInputElement).disabled,
		).toBe(true);
	});

	it("says what to do when there is no neo share", async () => {
		api.storage.layout.get.query.mockResolvedValue({
			...LAYOUT,
			neoShare: null,
		});
		wrap(<WherePage />);
		expect(
			await screen.findByText(/Choose neod's share under NAS shares first/),
		).toBeTruthy();
		expect(api.storage.mounts.browse.query).not.toHaveBeenCalled();
	});

	it("refuses a name with a capital letter or a space: no save", async () => {
		const user = userEvent.setup();
		wrap(<WherePage />);
		const input = await screen.findByLabelText("Folder name");
		await waitFor(() =>
			expect((input as HTMLInputElement).disabled).toBe(false),
		);
		await user.clear(input);
		await user.type(input, "Bad Name");
		expect(
			screen.getByText(
				"Use lower case letters, digits and -, up to 31 characters.",
			),
		).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "Save folder name",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(api.storage.layout.set.mutate).not.toHaveBeenCalled();
	});
});
