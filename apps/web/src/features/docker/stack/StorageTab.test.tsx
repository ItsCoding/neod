import { type StackDetail, stackItemId } from "@neo/shared";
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
import { mockViewport } from "@/test/media";
import { composeService, mount, STORAGE, WEB_DETAIL } from "../test-fixtures";
import { StorageTab } from "./StorageTab";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	addMount: vi.fn(),
	removeMount: vi.fn(),
	updateMount: vi.fn(),
	backupGet: vi.fn(),
	itemGet: vi.fn(),
	itemSummary: vi.fn(),
	itemConfig: vi.fn(),
	runNow: vi.fn(),
	shares: vi.fn(),
	browse: vi.fn(),
	layout: vi.fn(),
	volumeCreate: vi.fn(),
	hostInfo: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		stacks: {
			storage: {
				list: { query: mocks.list },
				addMount: { mutate: mocks.addMount },
				removeMount: { mutate: mocks.removeMount },
				updateMount: { mutate: mocks.updateMount },
			},
		},
		backups: {
			docker: {
				stack: {
					get: { query: mocks.backupGet },
				},
			},
			items: {
				get: { query: mocks.itemGet },
				summary: { query: mocks.itemSummary },
				config: { query: mocks.itemConfig },
				runNow: { mutate: mocks.runNow },
			},
		},
		docker: { volumes: { create: { mutate: mocks.volumeCreate } } },
		// 2c's router, not in this branch: the web calls it through one cast.
		storage: {
			mounts: {
				list: { query: mocks.shares },
				browse: { query: mocks.browse },
			},
			layout: { get: { query: mocks.layout } },
		},
	},
}));

const SHARES = [
	{
		spec: { name: "media", label: "Media" },
		purposes: ["docker"],
		status: { state: "mounted" },
	},
];

function renderTab(
	features: string[] = ["docker"],
	stack: StackDetail = WEB_DETAIL,
) {
	mocks.features.mockResolvedValue(features);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<StorageTab stack={stack} />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue(STORAGE);
	mocks.addMount.mockReset().mockResolvedValue({ ok: true });
	mocks.removeMount.mockReset().mockResolvedValue({ ok: true });
	mocks.updateMount.mockReset().mockResolvedValue({ ok: true });
	mocks.backupGet.mockReset().mockResolvedValue({
		stack: "webapp",
		volumes: [{ name: "webapp_data", enabled: false, nfs: false }],
		projectDir: true,
		stopDuringBackup: false,
	});
	mocks.itemGet
		.mockReset()
		.mockResolvedValue(
			item({ id: stackItemId(WEB_DETAIL.id), name: "webapp" }),
		);
	mocks.itemSummary.mockReset().mockResolvedValue(summary());
	mocks.itemConfig.mockReset().mockResolvedValue(null);
	mocks.runNow.mockReset().mockResolvedValue({ jobId: "j1" });
	mocks.shares.mockReset().mockResolvedValue(SHARES);
	mocks.browse.mockReset().mockResolvedValue([
		{ name: "movies", dir: true },
		{ name: "notes.txt", dir: false },
	]);
	mocks.layout.mockReset().mockResolvedValue({
		v: 1,
		neoShare: "media",
		homeShare: null,
		labels: {},
		boxFolders: { local: "neo-host" },
	});
	mocks.volumeCreate.mockReset().mockResolvedValue({ ok: true });
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "Europe/Berlin" });
	mockViewport(true);
});

describe("StorageTab", () => {
	it("lists the volume and the bind mounts with their checks", async () => {
		renderTab(["docker", "docker.nas"]);
		const tables = await screen.findAllByRole("table");
		expect(
			within(tables[0] as HTMLElement).getByText("webapp_data"),
		).toBeTruthy();
		expect(within(tables[0] as HTMLElement).getByText("340 MB")).toBeTruthy();
		const binds = tables[1] as HTMLElement;
		expect(within(binds).getByText("/srv/stacks/webapp/html")).toBeTruthy();
		expect(within(binds).getByText("Path missing")).toBeTruthy();
		expect(within(binds).getByText("On the NAS")).toBeTruthy();
		expect(screen.getByText(/Path missing: \/srv\/missing/)).toBeTruthy();
	});

	it("says that the disk is away, and not to make its folder anew", async () => {
		mocks.list.mockResolvedValue({
			...STORAGE,
			mounts: [
				mount({
					source: "/srv/disks/disk1/films",
					target: "/films",
					exists: false,
				}),
			],
		});
		renderTab(["docker"], { ...WEB_DETAIL, state: "waiting-disk" });
		expect(await screen.findByText("Waiting for a disk")).toBeTruthy();
		expect(await screen.findByText("Disk not connected")).toBeTruthy();
		expect(screen.queryByText(/Path missing/)).toBeNull();
	});

	it("suggests the stack's folder on neod's share and fills it on Use it", async () => {
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		await screen.findAllByRole("table");
		await user.click(
			screen.getAllByRole("button", { name: "Add mount" })[0] as HTMLElement,
		);
		await user.click(await screen.findByText("NAS folder"));
		expect(
			await screen.findByText("/mnt/neo/media/neo-host/docker/webapp"),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Use it" }));
		expect(
			await within(screen.getByRole("dialog")).findByText(
				"/mnt/neo/media/neo-host/docker/webapp",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Use it" })).toBeNull();
	});

	it("says the suggested folder is not there yet when its parent does not list it", async () => {
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		await screen.findAllByRole("table");
		await user.click(
			screen.getAllByRole("button", { name: "Add mount" })[0] as HTMLElement,
		);
		await user.click(await screen.findByText("NAS folder"));
		expect(
			await screen.findByText(/This folder is not there yet/),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Use it" })).toBeTruthy();
	});

	it("does not say so when the suggested folder is already there", async () => {
		const user = userEvent.setup();
		mocks.browse.mockImplementation(async ({ rel }: { rel: string }) =>
			rel === "neo-host/docker"
				? [{ name: "webapp", dir: true }]
				: [{ name: "movies", dir: true }],
		);
		renderTab(["docker", "docker.nas"]);
		await screen.findAllByRole("table");
		await user.click(
			screen.getAllByRole("button", { name: "Add mount" })[0] as HTMLElement,
		);
		await user.click(await screen.findByText("NAS folder"));
		expect(await screen.findByRole("button", { name: "Use it" })).toBeTruthy();
		await waitFor(() =>
			expect(mocks.browse).toHaveBeenCalledWith({
				name: "media",
				rel: "neo-host/docker",
			}),
		);
		expect(screen.queryByText(/This folder is not there yet/)).toBeNull();
	});

	it("NAS mounts are absent without docker.nas", async () => {
		renderTab(["docker"]);
		const tables = await screen.findAllByRole("table");
		expect(
			within(tables[1] as HTMLElement).queryByText("/mnt/neo/media/movies"),
		).toBeNull();
		const user = userEvent.setup();
		await user.click(
			screen.getAllByRole("button", { name: "Add mount" })[0] as HTMLElement,
		);
		expect(await screen.findByText("Bind mount")).toBeTruthy();
		expect(screen.queryByText("NAS folder")).toBeNull();
		expect(screen.queryByText("NFS volume")).toBeNull();
		expect(mocks.shares).not.toHaveBeenCalled();
	});

	it("shows the backup of the stack as a summary with a link into Backups, and no switches", async () => {
		renderTab(["docker", "docker.backups"]);
		const link = await screen.findByRole("link", { name: "Open in Backups" });
		expect(link.getAttribute("href")).toBe(
			`/backups/item/${encodeURIComponent(stackItemId(WEB_DETAIL.id))}`,
		);
		expect(mocks.itemGet).toHaveBeenCalledWith({
			id: stackItemId(WEB_DETAIL.id),
		});
		expect(
			screen.queryByRole("switch", { name: "Back up webapp_data" }),
		).toBeNull();
		expect(await screen.findByText("Off")).toBeTruthy();
	});

	it("has no backup summary without docker.backups", async () => {
		renderTab(["docker"]);
		await screen.findAllByRole("table");
		expect(screen.queryByRole("link", { name: "Open in Backups" })).toBeNull();
		expect(mocks.backupGet).not.toHaveBeenCalled();
		expect(mocks.itemGet).not.toHaveBeenCalled();
	});

	it("NAS path picker refuses the mount root and requires a subfolder", async () => {
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		await screen.findAllByRole("table");
		await user.click(
			screen.getAllByRole("button", { name: "Add mount" })[0] as HTMLElement,
		);
		await user.click(await screen.findByText("NAS folder"));
		expect(
			await screen.findByText(/share root cannot be mounted/),
		).toBeTruthy();
		await user.type(screen.getByLabelText("Path in the container"), "/media");
		await user.click(
			screen
				.getAllByRole("button", { name: "Add mount" })
				.at(-1) as HTMLElement,
		);
		expect(
			await screen.findByText(/Choose a subfolder of the share/),
		).toBeTruthy();
		expect(mocks.addMount).not.toHaveBeenCalled();
		await user.click(await screen.findByRole("button", { name: /movies/ }));
		expect(
			await within(screen.getByRole("dialog")).findByText(
				"/mnt/neo/media/movies",
			),
		).toBeTruthy();
		await user.click(
			screen
				.getAllByRole("button", { name: "Add mount" })
				.at(-1) as HTMLElement,
		);
		await waitFor(() => expect(mocks.addMount).toHaveBeenCalledTimes(1));
		expect(mocks.addMount).toHaveBeenCalledWith({
			name: "webapp",
			service: "web",
			kind: "nas",
			source: "/mnt/neo/media/movies",
			target: "/media",
			readOnly: false,
		});
	});

	it("NG: the whole share of a read-only share is mountable only with Read-only on", async () => {
		mocks.shares.mockResolvedValue([
			{ ...SHARES[0], spec: { name: "movies", readOnly: true } },
		]);
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		await screen.findAllByRole("table");
		await user.click(
			screen.getAllByRole("button", { name: "Add mount" })[0] as HTMLElement,
		);
		await user.click(await screen.findByText("NAS folder"));
		await user.type(screen.getByLabelText("Path in the container"), "/media");
		const submit = () =>
			screen
				.getAllByRole("button", { name: "Add mount" })
				.at(-1) as HTMLElement;
		// read-write mount of the root: refused in the dialog, nothing sent
		expect(await screen.findByText(/Turn on Read-only/)).toBeTruthy();
		await user.click(submit());
		expect(
			await screen.findByText(/turn on Read-only to mount it/),
		).toBeTruthy();
		expect(mocks.addMount).not.toHaveBeenCalled();
		await user.click(screen.getByRole("switch", { name: "Read-only" }));
		await user.click(submit());
		await waitFor(() => expect(mocks.addMount).toHaveBeenCalledTimes(1));
		expect(mocks.addMount).toHaveBeenCalledWith({
			name: "webapp",
			service: "web",
			kind: "nas",
			source: "/mnt/neo/movies",
			target: "/media",
			readOnly: true,
		});
	});

	it("an NFS volume is created first, then mounted", async () => {
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		await screen.findAllByRole("table");
		await user.click(
			screen.getAllByRole("button", { name: "Add mount" })[0] as HTMLElement,
		);
		await user.click(await screen.findByText("NFS volume"));
		await user.click(await screen.findByRole("button", { name: /movies/ }));
		await user.type(screen.getByLabelText("Path in the container"), "/data2");
		await user.click(
			screen
				.getAllByRole("button", { name: "Add mount" })
				.at(-1) as HTMLElement,
		);
		await waitFor(() => expect(mocks.addMount).toHaveBeenCalledTimes(1));
		expect(mocks.volumeCreate).toHaveBeenCalledWith({
			name: "webapp_data",
			driver: "nfs",
			nfs: { mount: "media", subdir: "movies" },
		});
		expect(mocks.addMount.mock.calls[0]?.[0]).toMatchObject({
			kind: "nfs-volume",
			source: "webapp_data",
		});
	});

	it("a mount added in neod can be removed, one from compose cannot", async () => {
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		await screen.findAllByRole("table");
		await user.click(
			screen.getByRole("button", {
				name: "Actions for /srv/stacks/webapp/html",
			}),
		);
		expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeTruthy();
		expect(screen.queryByRole("menuitem", { name: "Remove mount" })).toBeNull();
		await user.keyboard("{Escape}");
		await user.click(
			screen.getByRole("button", { name: "Actions for /mnt/neo/media/movies" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Remove mount" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Remove mount" }),
		);
		await waitFor(() => expect(mocks.removeMount).toHaveBeenCalledTimes(1));
		expect(mocks.removeMount).toHaveBeenCalledWith({
			name: "webapp",
			service: "web",
			target: "/media",
		});
		expect(
			(await screen.findAllByText("Applies on redeploy")).length,
		).toBeGreaterThan(0);
	});

	it("removes an added mount from its own service when two services use the path", async () => {
		const user = userEvent.setup();
		const inCompose = (service: string) =>
			mount({ service, source: `/srv/${service}`, target: "/data" });
		mocks.list.mockResolvedValue({
			volumes: [],
			mounts: [
				inCompose("web"),
				inCompose("worker"),
				mount({
					service: "worker",
					origin: "neo",
					source: "/srv/added",
					target: "/data",
				}),
			],
		});
		renderTab(["docker"], {
			...WEB_DETAIL,
			services: ["web", "worker"].map((name) =>
				composeService({ name, mounts: [inCompose(name)] }),
			),
		});
		await screen.findAllByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for /srv/added" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Remove mount" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Remove mount" }),
		);
		await waitFor(() => expect(mocks.removeMount).toHaveBeenCalledTimes(1));
		expect(mocks.removeMount).toHaveBeenCalledWith({
			name: "webapp",
			service: "worker",
			target: "/data",
		});
	});

	const addedBind = () => {
		mocks.list.mockResolvedValue({
			volumes: [],
			mounts: [
				mount({ origin: "neo", source: "/srv/data", target: "/data" }),
				mount({
					origin: "neo",
					kind: "nas",
					source: "/mnt/neo/media/movies",
					target: "/media",
					nas: { mount: "media", mounted: true },
				}),
			],
		});
	};
	const openMenu = async (
		user: ReturnType<typeof userEvent.setup>,
		source: string,
	) => {
		await screen.findAllByRole("table");
		await user.click(
			screen.getByRole("button", { name: `Actions for ${source}` }),
		);
	};
	const openEdit = async (
		user: ReturnType<typeof userEvent.setup>,
		source: string,
	) => {
		await openMenu(user, source);
		await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
		return screen.findByRole("dialog");
	};

	it("Edit changes a folder added in neod", async () => {
		addedBind();
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		const dialog = await openEdit(user, "/srv/data");
		const field = (label: string) =>
			within(dialog).getByLabelText(label) as HTMLInputElement;
		expect(field("Host path").value).toBe("/srv/data");
		expect(field("Path in the container").value).toBe("/data");
		expect(
			(
				within(dialog).getByRole("switch", {
					name: "Read-only",
				}) as HTMLInputElement
			).checked,
		).toBe(false);
		expect(within(dialog).getByText("web")).toBeTruthy();
		await user.clear(field("Path in the container"));
		await user.type(field("Path in the container"), "/files");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.updateMount).toHaveBeenCalledWith({
			name: "webapp",
			service: "web",
			target: "/data",
			source: "/srv/data",
			newTarget: "/files",
			readOnly: false,
		});
		expect(
			(await screen.findAllByText("Applies on redeploy")).length,
		).toBeGreaterThan(0);
	});

	it("Edit keeps the dialog open with the server's message when saving fails", async () => {
		addedBind();
		mocks.updateMount.mockRejectedValue(
			Object.assign(new Error("/files is already mounted on web"), {
				data: { code: "CONFLICT" },
			}),
		);
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		const dialog = await openEdit(user, "/srv/data");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(
			await within(dialog).findByText("/files is already mounted on web"),
		).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
		expect(screen.queryByText("Applies on redeploy")).toBeNull();
	});

	it("a NAS folder added in neod has no Edit", async () => {
		addedBind();
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		await openMenu(user, "/mnt/neo/media/movies");
		expect(
			await screen.findByRole("menuitem", { name: "Remove mount" }),
		).toBeTruthy();
		expect(screen.queryByRole("menuitem", { name: "Edit" })).toBeNull();
	});

	it("Edit on a mount of an inline stack's compose file leads to the Compose tab", async () => {
		const user = userEvent.setup();
		renderTab(["docker"]);
		await openMenu(user, "/srv/stacks/webapp/html");
		const edit = await screen.findByRole("menuitem", { name: "Edit" });
		expect(edit.getAttribute("href")).toBe("/docker/webapp/compose");
	});

	it("Edit on a mount of a git stack's compose file says where to change it", async () => {
		const user = userEvent.setup();
		renderTab(["docker"], {
			...WEB_DETAIL,
			sourceSpec: {
				kind: "git",
				url: "https://git.example.org/a/b.git",
				branch: "main",
				composePath: "deploy/compose.yaml",
				auth: "none",
				allowLan: false,
			},
		});
		const dialog = await openEdit(user, "/srv/stacks/webapp/html");
		expect(within(dialog).getByText("deploy/compose.yaml")).toBeTruthy();
		expect(dialog.textContent).toMatch(/repository/);
		expect(dialog.textContent).toMatch(/push/);
	});

	it("Edit on a mount of a folder stack's compose file names the file on the host", async () => {
		const user = userEvent.setup();
		renderTab(["docker"], {
			...WEB_DETAIL,
			composeFile: "/opt/apps/web/compose.yaml",
			sourceSpec: {
				kind: "directory",
				path: "/opt/apps/web",
				composeFile: "compose.yaml",
			},
		});
		const dialog = await openEdit(user, "/srv/stacks/webapp/html");
		expect(within(dialog).getByText("/opt/apps/web/compose.yaml")).toBeTruthy();
		expect(dialog.textContent).toMatch(/on the host/);
	});

	it("has no accessibility violations with the Edit dialog open", async () => {
		addedBind();
		const user = userEvent.setup();
		renderTab(["docker", "docker.nas"]);
		await openEdit(user, "/srv/data");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("has no accessibility violations, on a phone too", async () => {
		renderTab(["docker", "docker.nas"]);
		await screen.findAllByRole("table");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});
