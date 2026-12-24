import type {
	DockerNetwork,
	DockerVolume,
	ImageInfo,
	ImageProject,
	Registry,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { volumePlacesKey } from "@/features/docker/queries";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { container } from "../test-fixtures";
import { ContainersPage } from "./ContainersPage";
import { ImagesPage } from "./ImagesPage";
import { NetworksPage } from "./NetworksPage";
import { VolumesPage } from "./VolumesPage";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	hostInfo: vi.fn(),
	containers: vi.fn(),
	action: vi.fn(),
	images: vi.fn(),
	imageUpdate: vi.fn(),
	imagePrune: vi.fn(),
	imageCheck: vi.fn(),
	imageRemove: vi.fn(),
	imageProjects: vi.fn(),
	imageProjectCreate: vi.fn(),
	volumes: vi.fn(),
	volumeCreate: vi.fn(),
	volumeRemove: vi.fn(),
	volumeFiles: vi.fn(),
	networks: vi.fn(),
	networkCreate: vi.fn(),
	networkRemove: vi.fn(),
	registries: vi.fn(),
	registryAdd: vi.fn(),
	confirm: vi.fn(),
	runNow: vi.fn(),
	shares: vi.fn(),
	browse: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		jobs: {
			watch: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
			logTail: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
		},
		backups: { docker: { runNow: { mutate: mocks.runNow } } },
		imageProjects: {
			list: { query: mocks.imageProjects },
			create: { mutate: mocks.imageProjectCreate },
		},
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		auth: { confirm: { mutate: mocks.confirm } },
		docker: {
			containers: {
				list: { query: mocks.containers },
				action: { mutate: mocks.action },
			},
			images: {
				list: { query: mocks.images },
				update: { mutate: mocks.imageUpdate },
				prune: { mutate: mocks.imagePrune },
				checkUpdates: { mutate: mocks.imageCheck },
				remove: { mutate: mocks.imageRemove },
				pull: { mutate: vi.fn() },
			},
			volumes: {
				list: { query: mocks.volumes },
				create: { mutate: mocks.volumeCreate },
				remove: { mutate: mocks.volumeRemove },
				files: {
					list: { query: mocks.volumeFiles },
					prepareDownload: { mutate: vi.fn() },
				},
			},
			networks: {
				list: { query: mocks.networks },
				create: { mutate: mocks.networkCreate },
				remove: { mutate: mocks.networkRemove },
			},
			registries: {
				list: { query: mocks.registries },
				add: { mutate: mocks.registryAdd },
				test: { mutate: vi.fn() },
				remove: { mutate: vi.fn() },
			},
		},
		storage: {
			mounts: {
				list: { query: mocks.shares },
				browse: { query: mocks.browse },
			},
		},
	},
}));

const MB = 1e6;

function image(o: Partial<ImageInfo> & { id: string }): ImageInfo {
	return {
		repo: "busybox",
		tag: "1.36",
		digest: `sha256:${"a".repeat(64)}`,
		sizeBytes: 4 * MB,
		createdAt: Date.now() - 86_400_000,
		usedBy: [],
		containers: 0,
		update: null,
		...o,
	};
}
const IMAGES: ImageInfo[] = [
	image({
		id: "sha256:aaaaaaaaaaaa1",
		repo: "jellyfin/jellyfin",
		tag: "10.9",
		sizeBytes: 900 * MB,
		usedBy: ["jellyfin"],
		containers: 1,
		update: {
			checkedAt: Date.now(),
			available: true,
			remoteDigest: `sha256:${"b".repeat(64)}`,
			error: null,
		},
	}),
	image({
		id: "sha256:bbbbbbbbbbbb2",
		repo: "vaultwarden/server",
		tag: "1.32",
		sizeBytes: 120 * MB,
		usedBy: ["vaultwarden"],
		containers: 1,
	}),
	image({ id: "sha256:cccccccccccc3", sizeBytes: 300 * MB }),
	image({
		id: "sha256:dddddddddddd4",
		repo: null,
		tag: null,
		sizeBytes: 50 * MB,
	}),
];

const REGISTRIES: Registry[] = [
	{
		id: "r1",
		host: "ghcr.io",
		username: "user",
		note: "",
		lastCheck: { at: Date.now(), ok: true, error: null },
	},
];

function volume(o: Partial<DockerVolume> & { name: string }): DockerVolume {
	return {
		driver: "local",
		nfs: null,
		stack: null,
		mountpoint: `/var/lib/docker/volumes/${o.name}/_data`,
		sizeBytes: 200 * MB,
		createdAt: Date.now(),
		inUse: false,
		backup: null,
		...o,
	};
}
const VOLUMES: DockerVolume[] = [
	volume({
		name: "jellyfin_config",
		stack: "jellyfin",
		inUse: true,
		backup: {
			enabled: true,
			lastAt: Date.now() - 3_600_000,
			lastResult: "succeeded",
		},
	}),
	volume({ name: "old_cache" }),
	volume({
		name: "media_nfs",
		driver: "local",
		nfs: { mount: "media", subdir: "movies" },
	}),
];

function network(o: Partial<DockerNetwork> & { name: string }): DockerNetwork {
	return {
		id: o.name,
		driver: "bridge",
		subnet: null,
		gateway: null,
		internal: false,
		stack: null,
		containers: 0,
		system: false,
		neoManaged: false,
		...o,
	};
}
const NETWORKS: DockerNetwork[] = [
	network({ name: "bridge", system: true, subnet: "172.17.0.0/16" }),
	network({
		name: "neo-proxy",
		neoManaged: true,
		system: true,
		subnet: "172.30.0.0/24",
		containers: 3,
	}),
	network({ name: "jellyfin_default", stack: "jellyfin", containers: 1 }),
	network({ name: "scratch", subnet: "192.168.60.0/24" }),
];

const SHARES = [
	{
		spec: { name: "media", label: "Media" },
		purposes: ["docker"],
		status: { state: "mounted" },
	},
];

const CONTAINERS = [
	container({ name: "jellyfin", stack: "jellyfin" }),
	container({ name: "nextcloud", stack: "nextcloud" }),
	container({
		name: "tracker-app",
		stack: "tracker",
		state: "restarting",
		restartCount: 9,
	}),
	container({ name: "old", state: "exited", exitCode: 0 }),
];

function renderPage(page: ReactNode, href = "/") {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>{page}</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: [href] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return queryClient;
}

beforeEach(() => {
	mocks.features.mockReset().mockResolvedValue(["docker"]);
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "Europe/Berlin" });
	mocks.containers.mockReset().mockResolvedValue(CONTAINERS);
	mocks.action.mockReset().mockResolvedValue({ ok: true });
	mocks.images.mockReset().mockResolvedValue(IMAGES);
	mocks.imageUpdate.mockReset().mockResolvedValue({ jobId: "j1" });
	mocks.imagePrune
		.mockReset()
		.mockResolvedValue({ reclaimedBytes: 350 * MB, removed: ["a", "b"] });
	mocks.imageRemove.mockReset().mockResolvedValue({ ok: true });
	mocks.imageProjects.mockReset().mockResolvedValue([]);
	mocks.imageProjectCreate
		.mockReset()
		.mockImplementation(async ({ name }) => ({ name }));
	mocks.volumes.mockReset().mockResolvedValue(VOLUMES);
	mocks.volumeCreate.mockReset().mockResolvedValue({ ok: true });
	mocks.volumeRemove.mockReset().mockResolvedValue({ ok: true });
	mocks.networks.mockReset().mockResolvedValue(NETWORKS);
	mocks.networkCreate.mockReset().mockResolvedValue({ ok: true });
	mocks.networkRemove.mockReset().mockResolvedValue({ ok: true });
	mocks.registries.mockReset().mockResolvedValue(REGISTRIES);
	mocks.registryAdd
		.mockReset()
		.mockResolvedValue({ ...REGISTRIES[0], host: "reg.example.com" });
	mocks.runNow.mockReset().mockResolvedValue({ jobId: "j2" });
	mocks.shares.mockReset().mockResolvedValue(SHARES);
	mocks.browse.mockReset().mockResolvedValue([{ name: "movies", dir: true }]);
	mockViewport(true);
});

describe("ContainersPage", () => {
	it("the Problems filter shows the restarting container", async () => {
		const user = userEvent.setup();
		renderPage(<ContainersPage />);
		const table = await screen.findByRole("table");
		expect(within(table).getAllByText("jellyfin").length).toBeGreaterThan(0);
		await user.click(screen.getByRole("button", { name: "Problems" }));
		expect(within(table).getByText("tracker-app")).toBeTruthy();
		expect(within(table).queryAllByText("jellyfin")).toEqual([]);
	});

	it("a bulk stop asks once and calls the action for each container", async () => {
		const user = userEvent.setup();
		renderPage(<ContainersPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("checkbox", { name: "Select jellyfin" }));
		await user.click(
			screen.getByRole("checkbox", { name: "Select nextcloud" }),
		);
		await user.click(
			within(screen.getByRole("toolbar", { name: "Bulk actions" })).getByRole(
				"button",
				{ name: "Stop" },
			),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("jellyfin, nextcloud")).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Stop 2 containers" }),
		);
		await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(2));
		expect(mocks.action).toHaveBeenCalledWith({
			id: CONTAINERS[0]?.id,
			action: "stop",
		});
		expect(mocks.action).toHaveBeenCalledWith({
			id: CONTAINERS[1]?.id,
			action: "stop",
		});
	});

	it("a bulk restart keeps its dialog open with 'Restarting n of m', three calls at a time, and marks the rows", async () => {
		const user = userEvent.setup();
		const gates: (() => void)[] = [];
		mocks.action.mockImplementation(
			() =>
				new Promise((resolve) => {
					gates.push(() => resolve({ ok: true }));
				}),
		);
		renderPage(<ContainersPage />);
		await screen.findByRole("table");
		for (const name of ["jellyfin", "nextcloud", "tracker-app", "old"])
			await user.click(
				screen.getByRole("checkbox", { name: `Select ${name}` }),
			);
		await user.click(
			within(screen.getByRole("toolbar", { name: "Bulk actions" })).getByRole(
				"button",
				{ name: "Restart" },
			),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Restart 4 containers" }),
		);
		// At most three calls are in flight; the fourth waits for one of them.
		await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(3));
		expect(within(dialog).getByRole("status").textContent).toContain(
			"Restarting 0 of 4",
		);
		// Every selected row is marked at once, the one that waits for a free slot too.
		expect(screen.getAllByText("Restarting…")).toHaveLength(4);
		gates.shift()?.();
		await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(4));
		await waitFor(() =>
			expect(within(dialog).getByRole("status").textContent).toContain(
				"Restarting 1 of 4",
			),
		);
		// Still open until the last one has answered.
		expect(screen.queryByRole("dialog")).toBeTruthy();
		for (const gate of gates.splice(0)) gate();
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(await screen.findByText("4 containers restarted")).toBeTruthy();
	});

	it("a bulk restart that fails for one container stays open with the reason", async () => {
		const user = userEvent.setup();
		mocks.action.mockImplementation(async ({ id }: { id: string }) => {
			if (id === CONTAINERS[1]?.id) throw new Error("No such container");
			return { ok: true };
		});
		renderPage(<ContainersPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("checkbox", { name: "Select jellyfin" }));
		await user.click(
			screen.getByRole("checkbox", { name: "Select nextcloud" }),
		);
		await user.click(
			within(screen.getByRole("toolbar", { name: "Bulk actions" })).getByRole(
				"button",
				{ name: "Restart" },
			),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Restart 2 containers" }),
		);
		expect(
			await within(dialog).findByText(/1 of 2 could not be restarted/),
		).toBeTruthy();
		expect(
			within(dialog).getByText(/nextcloud: No such container/),
		).toBeTruthy();
		// The container that failed is still selected for another try.
		expect(screen.getByText("1 selected")).toBeTruthy();
	});

	it("a single container action marks its row and names the container in the toast", async () => {
		const user = userEvent.setup();
		let finish: () => void = () => {};
		mocks.action.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = () => resolve({ ok: true });
				}),
		);
		renderPage(<ContainersPage />);
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for nextcloud" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: "Stop" }));
		expect(await screen.findByText("Stopping…")).toBeTruthy();
		finish();
		expect(await screen.findByText("nextcloud stopped")).toBeTruthy();
	});

	it("the header checkbox selects every row that matches the filter", async () => {
		const user = userEvent.setup();
		renderPage(<ContainersPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Problems" }));
		await user.click(
			screen.getByRole("checkbox", { name: "Select all containers" }),
		);
		expect(screen.getByText("1 selected")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "All" }));
		expect(screen.getByText("1 selected")).toBeTruthy();
	});

	it("a phone shows a list and is accessible", async () => {
		mockViewport(false);
		renderPage(<ContainersPage />);
		expect((await screen.findAllByText("jellyfin")).length).toBeGreaterThan(0);
		expect(screen.queryByRole("table")).toBeNull();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("has no accessibility violations on desktop", async () => {
		renderPage(<ContainersPage />);
		await screen.findByRole("table");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});

describe("ImagesPage", () => {
	it("Update and redeploy calls images.update with redeploy", async () => {
		const user = userEvent.setup();
		renderPage(<ImagesPage />);
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Update and redeploy" }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Update and redeploy" }),
		);
		await waitFor(() => expect(mocks.imageUpdate).toHaveBeenCalledTimes(1));
		expect(mocks.imageUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				ref: "jellyfin/jellyfin:10.9",
				redeploy: true,
			}),
		);
	});

	it("Check for updates asks the registries and shows the result", async () => {
		const user = userEvent.setup();
		renderPage(<ImagesPage />);
		await screen.findByRole("table");
		mocks.imageCheck.mockResolvedValue([]);
		await user.click(screen.getByRole("button", { name: "Check for updates" }));
		await waitFor(() => expect(mocks.imageCheck).toHaveBeenCalledTimes(1));
		// the list is read again afterwards
		await waitFor(() =>
			expect(mocks.images.mock.calls.length).toBeGreaterThan(1),
		);
	});

	it("prune all shows the reclaimed size", async () => {
		const user = userEvent.setup();
		renderPage(<ImagesPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: /Prune 2 images/ }),
		);
		expect(await within(dialog).findByText("350 MB freed")).toBeTruthy();
		// the call names the images the dialog showed
		expect(mocks.imagePrune).toHaveBeenCalledWith({
			all: true,
			only: ["sha256:cccccccccccc3", "sha256:dddddddddddd4"],
		});
	});

	it("the registry password is a secret field and is never rendered back", async () => {
		const user = userEvent.setup();
		renderPage(<ImagesPage />);
		await screen.findByRole("table");
		expect(await screen.findByText("ghcr.io")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Add registry" }));
		const dialog = await screen.findByRole("dialog");
		const token = within(dialog).getByLabelText("Access token");
		expect((token as HTMLInputElement).type).toBe("password");
		await user.type(
			within(dialog).getByLabelText("Registry host"),
			"reg.example.com",
		);
		await user.type(within(dialog).getByLabelText("Username"), "user");
		await user.type(token, "s3cret-token");
		await user.click(
			within(dialog).getByRole("button", { name: "Add registry" }),
		);
		await waitFor(() => expect(mocks.registryAdd).toHaveBeenCalledTimes(1));
		expect(mocks.registryAdd).toHaveBeenCalledWith({
			host: "reg.example.com",
			username: "user",
			password: "s3cret-token",
			note: "",
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(document.body.textContent).not.toContain("s3cret-token");
	});

	it("adding a registry asks for the password again when the login is old, then adds it", async () => {
		mocks.registryAdd
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ id: "r2", host: "reg.example.com" });
		mocks.confirm.mockResolvedValue({});
		const user = userEvent.setup();
		renderPage(<ImagesPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Add registry" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(
			within(dialog).getByLabelText("Registry host"),
			"reg.example.com",
		);
		await user.type(within(dialog).getByLabelText("Username"), "user");
		await user.type(within(dialog).getByLabelText("Access token"), "tok");
		await user.click(
			within(dialog).getByRole("button", { name: "Add registry" }),
		);
		const confirm = await screen.findByRole("heading", {
			name: "Confirm it's you",
		});
		expect(confirm).toBeTruthy();
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		await waitFor(() => expect(mocks.registryAdd).toHaveBeenCalledTimes(2));
		expect(mocks.confirm).toHaveBeenCalledTimes(1);
	});

	it("filters to unused images", async () => {
		const user = userEvent.setup();
		renderPage(<ImagesPage />);
		const table = await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: /Unused/ }));
		expect(within(table).queryByText("jellyfin/jellyfin")).toBeNull();
		expect(within(table).getByText("busybox")).toBeTruthy();
	});

	describe("image projects", () => {
		const PROJECT: ImageProject = {
			id: "p1",
			name: "hello",
			dockerfile: "Dockerfile",
			buildArgs: {},
			createdAt: 1,
			updatedAt: 1,
			latest: { number: 2, imageId: "sha256:bbbb" },
			baseImage: null,
			staleStacks: ["shop"],
		};
		const LOCAL = image({
			id: "sha256:eeeeeeeeeeee5",
			repo: "local/hello",
			tag: "latest",
			usedBy: ["shop"],
			containers: 1,
			update: {
				checkedAt: Date.now(),
				available: true,
				remoteDigest: `sha256:${"c".repeat(64)}`,
				error: null,
			},
		});

		it("lists the projects with a link to each and the latest build", async () => {
			mocks.imageProjects.mockResolvedValue([PROJECT]);
			renderPage(<ImagesPage />);
			const link = await screen.findByRole("link", { name: /hello/ });
			expect(link.getAttribute("href")).toBe("/docker/images/hello/files");
			expect(screen.getByText("local/hello:latest · build #2")).toBeTruthy();
			expect(screen.getByText("1 stack on an older build")).toBeTruthy();
		});

		it("From Dockerfile opens the dialog that creates a project", async () => {
			const user = userEvent.setup();
			renderPage(<ImagesPage />);
			await screen.findByRole("table");
			await user.click(screen.getByRole("button", { name: "From Dockerfile" }));
			const dialog = await screen.findByRole("dialog");
			await user.type(within(dialog).getByLabelText("Name"), "my-app");
			await user.click(within(dialog).getByRole("button", { name: "Create" }));
			await waitFor(() =>
				expect(mocks.imageProjectCreate).toHaveBeenCalledWith({
					name: "my-app",
				}),
			);
		});

		it("?dockerfile=1 (the title bar's From Dockerfile) opens the same dialog once", async () => {
			renderPage(<ImagesPage />, "/?dockerfile=1");
			const dialog = await screen.findByRole("dialog");
			expect(within(dialog).getByLabelText("Name")).toBeTruthy();
		});

		it("an update of a local image is a newer local build, not a registry update", async () => {
			mocks.images.mockResolvedValue([...IMAGES.slice(1), LOCAL]);
			renderPage(<ImagesPage />);
			await screen.findByRole("table");
			expect(
				screen.getByText("Newer local build available for local/hello"),
			).toBeTruthy();
			expect(screen.queryByText(/Update available for/)).toBeNull();
		});

		it("the update of a local image redeploys without pulling", async () => {
			mocks.images.mockResolvedValue([...IMAGES.slice(1), LOCAL]);
			const user = userEvent.setup();
			renderPage(<ImagesPage />);
			await screen.findByRole("table");
			await user.click(screen.getByRole("button", { name: "Redeploy stacks" }));
			const dialog = await screen.findByRole("dialog");
			expect(within(dialog).getByText(/built on this host/)).toBeTruthy();
			expect(within(dialog).queryByText(/pull local\/hello/)).toBeNull();
		});

		it("a local image cannot be pulled again", async () => {
			mocks.images.mockResolvedValue([LOCAL]);
			const user = userEvent.setup();
			renderPage(<ImagesPage />);
			await screen.findByRole("table");
			await user.click(
				screen.getByRole("button", { name: "Actions for local/hello" }),
			);
			const pull = await screen.findByRole("menuitem", { name: /Pull again/ });
			expect(pull.getAttribute("aria-disabled")).toBe("true");
		});
	});

	it("a phone shows a list and is accessible", async () => {
		mockViewport(false);
		renderPage(<ImagesPage />);
		expect(
			(await screen.findAllByText(/jellyfin:10.9/)).length,
		).toBeGreaterThan(0);
		expect(screen.queryByRole("table")).toBeNull();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("has no accessibility violations on desktop", async () => {
		renderPage(<ImagesPage />);
		await screen.findByRole("table");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});

describe("VolumesPage", () => {
	it("an NFS volume needs a share and a subfolder", async () => {
		mocks.features.mockResolvedValue(["docker", "docker.nas"]);
		const user = userEvent.setup();
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "New volume" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText("Name"), "paperless_media");
		await user.selectOptions(
			await within(dialog).findByLabelText("Driver"),
			"nfs",
		);
		const create = within(dialog).getByRole("button", {
			name: "Create volume",
		});
		expect((create as HTMLButtonElement).disabled).toBe(true);
		expect(
			await within(dialog).findByText(/share root cannot be mounted/),
		).toBeTruthy();
		await user.click(
			await within(dialog).findByRole("button", { name: /movies/ }),
		);
		expect((create as HTMLButtonElement).disabled).toBe(false);
		await user.click(create);
		await waitFor(() => expect(mocks.volumeCreate).toHaveBeenCalledTimes(1));
		expect(mocks.volumeCreate).toHaveBeenCalledWith({
			name: "paperless_media",
			driver: "nfs",
			nfs: { mount: "media", subdir: "movies" },
		});
	});

	it("without docker.nas only local volumes are offered", async () => {
		const user = userEvent.setup();
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "New volume" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByLabelText("Driver")).toBeNull();
		await user.type(within(dialog).getByLabelText("Name"), "scratch_data");
		await user.click(
			within(dialog).getByRole("button", { name: "Create volume" }),
		);
		await waitFor(() =>
			expect(mocks.volumeCreate).toHaveBeenCalledWith({
				name: "scratch_data",
				driver: "local",
			}),
		);
	});

	it("Browse files opens the read-only file view of that volume", async () => {
		mocks.volumeFiles.mockResolvedValue({
			volume: "jellyfin_config",
			path: "/",
			entries: [],
			truncated: false,
			unshown: 0,
		});
		const user = userEvent.setup();
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for jellyfin_config" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Browse files/ }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Files in jellyfin_config",
		});
		await within(dialog).findByText("This volume is empty.");
		expect(mocks.volumeFiles).toHaveBeenCalledWith(
			{ volume: "jellyfin_config", path: "/" },
			expect.anything(),
		);
	});

	it("hides the backup column and menu entry without docker.backups", async () => {
		renderPage(<VolumesPage />);
		const table = await screen.findByRole("table");
		expect(within(table).queryByText("Last backup")).toBeNull();
		await userEvent
			.setup()
			.click(
				screen.getByRole("button", { name: "Actions for jellyfin_config" }),
			);
		expect(screen.queryByRole("menuitem", { name: /Back up now/ })).toBeNull();
	});

	it("shows the backup column and runs a backup with docker.backups", async () => {
		mocks.features.mockResolvedValue(["docker", "docker.backups"]);
		const user = userEvent.setup();
		renderPage(<VolumesPage />);
		const table = await screen.findByRole("table");
		expect(await within(table).findByText("Last backup")).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Actions for jellyfin_config" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Back up now/ }),
		);
		await waitFor(() => expect(mocks.runNow).toHaveBeenCalledTimes(1));
		expect(mocks.runNow.mock.calls[0]?.[0]).toMatchObject({
			stack: "jellyfin",
		});
	});

	it("deleting asks for the name; a volume in use cannot be deleted", async () => {
		const user = userEvent.setup();
		const queryClient = renderPage(<VolumesPage />);
		// the list Files draws its volumes from, as an open window of it holds it
		queryClient.setQueryData(volumePlacesKey, []);
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for jellyfin_config" }),
		);
		const used = await screen.findByRole("menuitem", {
			name: /In use by jellyfin/,
		});
		expect(
			used.getAttribute("aria-disabled") === "true" ||
				(used as HTMLButtonElement).disabled,
		).toBe(true);
		await user.keyboard("{Escape}");
		await user.click(
			screen.getByRole("button", { name: "Actions for old_cache" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Delete volume/ }),
		);
		const dialog = await screen.findByRole("dialog");
		const del = within(dialog).getByRole("button", { name: "Delete volume" });
		expect((del as HTMLButtonElement).disabled).toBe(true);
		await user.type(within(dialog).getByLabelText(/Type/), "old_cache");
		await user.click(del);
		await waitFor(() => expect(mocks.volumeRemove).toHaveBeenCalledTimes(1));
		expect(mocks.volumeRemove).toHaveBeenCalledWith({
			name: "old_cache",
			confirm: "old_cache",
		});
		await waitFor(() =>
			expect(queryClient.getQueryState(volumePlacesKey)?.isInvalidated).toBe(
				true,
			),
		);
	});

	it("a refused volume delete stays open with the reason", async () => {
		mocks.volumeRemove.mockRejectedValue(new Error("old_cache is mounted"));
		const user = userEvent.setup();
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for old_cache" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Delete volume/ }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText(/Type/), "old_cache");
		await user.click(
			within(dialog).getByRole("button", { name: "Delete volume" }),
		);
		expect(
			await within(dialog).findByText(/old_cache is mounted/),
		).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("Prune unused never offers the volumes of a stopped stack", async () => {
		mocks.volumes.mockResolvedValue([
			volume({ name: "jellyfin_data", stack: "jellyfin", inUse: false }),
			volume({ name: "old_cache" }),
		]);
		const user = userEvent.setup();
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/old_cache/)).toBeTruthy();
		expect(within(dialog).queryByText(/jellyfin_data/)).toBeNull();
		await user.type(within(dialog).getByLabelText(/Type/), "prune");
		await user.click(
			within(dialog).getByRole("button", { name: "Delete 1 volume" }),
		);
		await waitFor(() => expect(mocks.volumeRemove).toHaveBeenCalledTimes(1));
		expect(mocks.volumeRemove).toHaveBeenCalledWith({
			name: "old_cache",
			confirm: "old_cache",
		});
	});

	it("Prune unused is off when only a stack's volumes are unused", async () => {
		mocks.volumes.mockResolvedValue([
			volume({ name: "jellyfin_data", stack: "jellyfin", inUse: false }),
		]);
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
		const prune = screen.getByRole("button", { name: "Prune unused" });
		expect(
			prune.getAttribute("aria-disabled") ?? prune.hasAttribute("disabled"),
		).toBeTruthy();
	});

	it("when a volume cannot be deleted the dialog says how many went and the others stay", async () => {
		const present = new Set(["a_cache", "b_cache", "c_cache"]);
		mocks.volumes.mockImplementation(async () =>
			[...present].map((name) => volume({ name })),
		);
		mocks.volumeRemove.mockImplementation(
			async ({ name }: { name: string }) => {
				if (name === "b_cache") throw new Error("b_cache is busy");
				present.delete(name);
				return { ok: true };
			},
		);
		const user = userEvent.setup();
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText(/Type/), "prune");
		await user.click(
			within(dialog).getByRole("button", { name: "Delete 3 volumes" }),
		);
		expect(await within(dialog).findByText(/2 of 3 deleted/)).toBeTruthy();
		expect(within(dialog).getByText(/b_cache is busy/)).toBeTruthy();
		// The dialog is still open, and the list holds only what was not deleted.
		expect(screen.getByRole("dialog")).toBeTruthy();
		await waitFor(() => {
			expect(screen.queryByRole("cell", { name: "a_cache" })).toBeNull();
			expect(
				screen.getByText("b_cache", { selector: "td *, td" }),
			).toBeTruthy();
		});
	});

	it("a phone shows a list and is accessible", async () => {
		mockViewport(false);
		renderPage(<VolumesPage />);
		expect((await screen.findAllByText("old_cache")).length).toBeGreaterThan(0);
		expect(screen.queryByRole("table")).toBeNull();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("has no accessibility violations on desktop", async () => {
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});

describe("NetworksPage", () => {
	it("neo-proxy is managed by neod and has no delete action", async () => {
		const user = userEvent.setup();
		renderPage(<NetworksPage />);
		const table = await screen.findByRole("table");
		expect(within(table).getByText("managed by neod")).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Actions for neo-proxy" }),
		);
		expect(
			await screen.findByRole("menuitem", { name: "Inspect" }),
		).toBeTruthy();
		expect(
			screen.queryByRole("menuitem", { name: /Delete network/ }),
		).toBeNull();
		expect(screen.queryByRole("menuitem", { name: /In use/ })).toBeNull();
	});

	it("a network made in neod carries the managed label and can still be deleted", async () => {
		mocks.networks.mockResolvedValue([
			network({
				name: "shared-db",
				neoManaged: true,
				subnet: "192.168.77.0/24",
			}),
		]);
		const user = userEvent.setup();
		renderPage(<NetworksPage />);
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for shared-db" }),
		);
		expect(
			await screen.findByRole("menuitem", { name: /Delete network/ }),
		).toBeTruthy();
	});

	it("creates a network with the subnet and internal flag", async () => {
		const user = userEvent.setup();
		renderPage(<NetworksPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "New network" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText("Name"), "shared-db");
		await user.type(within(dialog).getByLabelText(/Subnet/), "192.168.50.0/24");
		await user.click(within(dialog).getByRole("switch"));
		await user.click(
			within(dialog).getByRole("button", { name: "Create network" }),
		);
		await waitFor(() => expect(mocks.networkCreate).toHaveBeenCalledTimes(1));
		expect(mocks.networkCreate).toHaveBeenCalledWith({
			name: "shared-db",
			subnet: "192.168.50.0/24",
			internal: true,
		});
	});

	it("refuses a public subnet before sending", async () => {
		const user = userEvent.setup();
		renderPage(<NetworksPage />);
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "New network" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText("Name"), "pub");
		await user.type(within(dialog).getByLabelText(/Subnet/), "8.8.8.0/24");
		const create = within(dialog).getByRole("button", {
			name: "Create network",
		});
		expect((create as HTMLButtonElement).disabled).toBe(true);
		expect(mocks.networkCreate).not.toHaveBeenCalled();
	});

	it("deletes an unused network and refuses one in use", async () => {
		const user = userEvent.setup();
		renderPage(<NetworksPage />);
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for jellyfin_default" }),
		);
		const used = await screen.findByRole("menuitem", {
			name: /In use by 1 container/,
		});
		expect(
			used.getAttribute("aria-disabled") === "true" ||
				(used as HTMLButtonElement).disabled,
		).toBe(true);
		await user.keyboard("{Escape}");
		await user.click(
			screen.getByRole("button", { name: "Actions for scratch" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Delete network/ }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Delete network" }),
		);
		await waitFor(() =>
			expect(mocks.networkRemove).toHaveBeenCalledWith({ name: "scratch" }),
		);
	});

	it("a refused delete stays open with the reason, and the row stays", async () => {
		mocks.networkRemove.mockRejectedValue(new Error("scratch is busy"));
		const user = userEvent.setup();
		renderPage(<NetworksPage />);
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for scratch" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Delete network/ }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Delete network" }),
		);
		expect(await within(dialog).findByText(/scratch is busy/)).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Actions for scratch", hidden: true }),
		).toBeTruthy();
	});

	it("a phone shows a list and is accessible", async () => {
		mockViewport(false);
		renderPage(<NetworksPage />);
		expect((await screen.findAllByText("neo-proxy")).length).toBeGreaterThan(0);
		expect(screen.queryByRole("table")).toBeNull();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("has no accessibility violations on desktop", async () => {
		renderPage(<NetworksPage />);
		await screen.findByRole("table");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});
