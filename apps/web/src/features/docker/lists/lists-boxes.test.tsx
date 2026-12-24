import type {
	Container,
	DockerLeftOut,
	DockerNetwork,
	DockerVolume,
	ImageInfo,
	LogEvent,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import { NoBuildContext } from "../boxes";
import { formatSize } from "../format";
import { ContainerLogsPage } from "../logs/ContainerLogsPage";
import { container } from "../test-fixtures";
import { ContainersPage } from "./ContainersPage";
import { ImagesPage } from "./ImagesPage";
import { NetworksPage } from "./NetworksPage";
import { VolumesPage } from "./VolumesPage";

/** The Docker lists while a second box exists: chip, filter, the box in every action, and the rows of a box that is away. */

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	boxesList: vi.fn(),
	wake: vi.fn(),
	containers: vi.fn(),
	action: vi.fn(),
	images: vi.fn(),
	imageRemove: vi.fn(),
	imagePrune: vi.fn(),
	imagePull: vi.fn(),
	volumes: vi.fn(),
	volumeRemove: vi.fn(),
	networks: vi.fn(),
	leftOut: vi.fn(),
	stream: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		host: { info: { query: async () => ({ timeZone: "UTC" }) } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			wake: { mutate: mocks.wake },
		},
		jobs: {
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			logTail: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		imageProjects: { list: { query: async () => [] } },
		docker: {
			leftOut: { query: mocks.leftOut },
			containers: {
				list: { query: mocks.containers },
				action: { mutate: mocks.action },
			},
			images: {
				list: { query: mocks.images },
				remove: { mutate: mocks.imageRemove },
				prune: { mutate: mocks.imagePrune },
				pull: { mutate: mocks.imagePull },
			},
			volumes: {
				list: { query: mocks.volumes },
				remove: { mutate: mocks.volumeRemove },
			},
			networks: { list: { query: mocks.networks } },
			registries: { list: { query: async () => [] } },
			logs: { stream: { subscribe: mocks.stream } },
		},
	},
}));

const FAR = { box: SECOND.id, offline: false, seenAt: Date.now() - 60_000 };

const hex = (c: string) => c.repeat(64);

const CONTAINERS: Container[] = [
	container({ id: hex("a"), name: "web-local", project: "web" }),
	container({ id: hex("b"), name: "web-far", ...FAR }),
	container({ id: hex("c"), name: "old-far", state: "exited", ...FAR }),
];

function image(o: Partial<ImageInfo> & { id: string }): ImageInfo {
	return {
		repo: "busybox",
		tag: "1.36",
		digest: null,
		sizeBytes: 4_000_000,
		createdAt: Date.now() - 86_400_000,
		usedBy: [],
		containers: 0,
		update: null,
		...o,
	};
}
// both boxes hold this very image
const BOTH = `sha256:${hex("d")}`;
const IMAGES: ImageInfo[] = [image({ id: BOTH }), image({ id: BOTH, ...FAR })];

function volume(o: Partial<DockerVolume> & { name: string }): DockerVolume {
	return {
		driver: "local",
		nfs: null,
		stack: null,
		mountpoint: `/var/lib/docker/volumes/${o.name}/_data`,
		sizeBytes: 200_000_000,
		createdAt: Date.now(),
		inUse: false,
		backup: null,
		...o,
	};
}
const VOLUMES: DockerVolume[] = [
	volume({ name: "cache" }),
	volume({ name: "cache", ...FAR }),
	volume({ name: "web_data", stack: "web", inUse: true, ...FAR }),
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
	network({ name: "scratch" }),
	network({ name: "scratch", id: "far-scratch", ...FAR }),
];

const away = <T extends { box?: string; offline?: boolean }>(list: T[]): T[] =>
	list.map((x) => (x.box ? { ...x, offline: true } : x));
const OFFLINE_SECOND = { ...SECOND, link: "offline" as const };

function renderPage(page: ReactNode) {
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
		history: createMemoryHistory({ initialEntries: ["/"] }),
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

/** box-2 goes away (or comes back) while the page is open: every list is read again. */
async function secondBox(queryClient: QueryClient, link: "online" | "offline") {
	const on = link === "online";
	const lists = <T extends { box?: string; offline?: boolean }>(list: T[]) =>
		on ? list : away(list);
	mocks.boxesList.mockResolvedValue([LOCAL, on ? SECOND : OFFLINE_SECOND]);
	mocks.containers.mockResolvedValue(lists(CONTAINERS));
	mocks.images.mockResolvedValue(lists(IMAGES));
	mocks.volumes.mockResolvedValue(lists(VOLUMES));
	await act(() => queryClient.refetchQueries());
}

/** The table row that names `name` on the box `boxName`. */
const rowOf = (name: string, boxName: string) => {
	const rows = within(screen.getByRole("table")).getAllByRole("row");
	const found = rows.find(
		(row) => within(row).queryByText(name) && within(row).queryByText(boxName),
	);
	if (!found) throw new Error(`no row of ${name} on ${boxName}`);
	return found;
};
const filterTo = async (name: RegExp) =>
	userEvent.click(
		within(screen.getByRole("group", { name: "Filter by box" })).getByRole(
			"button",
			{ name },
		),
	);
/** The reason a button that cannot be used carries. */
const reasonOf = (el: HTMLElement) =>
	document.getElementById(el.getAttribute("aria-describedby") ?? "")
		?.textContent;
const openMenu = async (row: HTMLElement) =>
	userEvent.click(within(row).getByRole("button", { name: /^Actions for/ }));

beforeEach(() => {
	mockViewport(true);
	mocks.features.mockReset().mockResolvedValue(["docker.backups", "settings"]);
	mocks.boxesList.mockReset().mockResolvedValue([LOCAL, SECOND]);
	mocks.wake.mockReset().mockResolvedValue({ ok: true });
	mocks.containers.mockReset().mockResolvedValue(CONTAINERS);
	mocks.images.mockReset().mockResolvedValue(IMAGES);
	mocks.volumes.mockReset().mockResolvedValue(VOLUMES);
	mocks.networks.mockReset().mockResolvedValue(NETWORKS);
	mocks.leftOut.mockReset().mockResolvedValue([]);
	mocks.action.mockReset().mockResolvedValue({ ok: true });
	mocks.imageRemove.mockReset().mockResolvedValue({ ok: true });
	mocks.imagePrune
		.mockReset()
		.mockImplementation(async ({ only }: { only: string[] }) => ({
			removed: only,
			reclaimedBytes: 1,
		}));
	mocks.imagePull.mockReset().mockResolvedValue({ jobId: "j1" });
	mocks.volumeRemove.mockReset().mockResolvedValue({ ok: true });
	mocks.stream.mockReset().mockReturnValue({ unsubscribe: () => {} });
});

describe("with one box", () => {
	it("shows no chip and no filter, and asks as before", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.containers.mockResolvedValue([CONTAINERS[0]]);
		renderPage(<ContainersPage />);
		expect(await screen.findByText("web-local")).toBeTruthy();
		expect(screen.queryByRole("group", { name: "Filter by box" })).toBeNull();
		expect(screen.queryByText("neo-host")).toBeNull();
		expect(mocks.containers).toHaveBeenLastCalledWith({ all: true });
		expect(mocks.leftOut).not.toHaveBeenCalled();
		await openMenu(screen.getAllByRole("row")[1] as HTMLElement);
		await userEvent.click(screen.getByRole("menuitem", { name: "Stop" }));
		await waitFor(() =>
			expect(mocks.action).toHaveBeenCalledWith({
				id: hex("a"),
				action: "stop",
			}),
		);
	});
});

describe("containers", () => {
	it("names the box of every row and filters by it", async () => {
		renderPage(<ContainersPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		expect(await screen.findByText("web-far")).toBeTruthy();
		await waitFor(() =>
			expect(mocks.containers).toHaveBeenLastCalledWith({
				all: true,
				boxes: true,
			}),
		);
		expect(rowOf("web-local", "neo-host")).toBeTruthy();
		await filterTo(/^box-2/);
		expect(screen.queryByText("web-local")).toBeNull();
		expect(screen.getByText("web-far")).toBeTruthy();
		await filterTo(/^neo-host/);
		expect(screen.queryByText("web-far")).toBeNull();
		await filterTo(/^All boxes/);
		expect(screen.getByText("web-far")).toBeTruthy();
		expect((await axe(document.body)).violations).toEqual([]);
	});

	it("sends the box with an action on a container of another box, alone and in bulk", async () => {
		renderPage(<ContainersPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByText("web-far");
		await openMenu(rowOf("web-far", "box-2"));
		await userEvent.click(screen.getByRole("menuitem", { name: "Stop" }));
		await waitFor(() =>
			expect(mocks.action).toHaveBeenCalledWith({
				id: hex("b"),
				action: "stop",
				box: SECOND.id,
			}),
		);
		mocks.action.mockClear();
		await userEvent.click(
			screen.getByRole("checkbox", { name: "Select all containers" }),
		);
		await userEvent.click(
			within(screen.getByRole("toolbar")).getByRole("button", {
				name: "Restart",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("web-far (box-2)");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Restart 3 containers" }),
		);
		await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(3));
		expect(mocks.action.mock.calls.map((c) => c[0])).toEqual([
			{ id: hex("a"), action: "restart" },
			{ id: hex("b"), action: "restart", box: SECOND.id },
			{ id: hex("c"), action: "restart", box: SECOND.id },
		]);
	});

	it("shows the rows of a box that is away as offline, with no action and the age of the list", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL, OFFLINE_SECOND]);
		mocks.containers.mockResolvedValue(away(CONTAINERS));
		renderPage(<ContainersPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByText("web-far");
		const row = rowOf("web-far", "box-2");
		expect(row.hasAttribute("data-off")).toBe(true);
		expect(row.textContent).toContain("Offline");
		expect(row.textContent).not.toContain("Running");
		expect(within(row).getByRole("checkbox").hasAttribute("disabled")).toBe(
			true,
		);
		const actions = within(row).getByRole("button", { name: /^Actions for/ });
		expect(actions.getAttribute("aria-disabled")).toBe("true");
		expect(reasonOf(actions)).toBe("box-2 is offline.");
		expect(screen.getByText(/box-2 has been offline since/)).toBeTruthy();
		expect(
			screen.getByText(/Its 2 containers are shown the way they were at/),
		).toBeTruthy();
		expect(screen.getByText("1 running · 2 not known")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Wake box-2" }));
		expect(mocks.wake).toHaveBeenCalledWith({ id: SECOND.id });
		await userEvent.click(screen.getByRole("button", { name: "Running" }));
		expect(screen.queryByText("web-far")).toBeNull();
	});

	it("says how many rows of a box are not shown", async () => {
		const left: DockerLeftOut[] = [
			{ box: SECOND.id, name: "box-2", list: "containers", count: 2 },
			{ box: SECOND.id, name: "box-2", list: "images", count: 1 },
		];
		mocks.leftOut.mockResolvedValue(left);
		renderPage(<ContainersPage />);
		expect(
			await screen.findByText(
				"2 containers of box-2 could not be read and are not shown.",
			),
		).toBeTruthy();
		expect(screen.queryByText(/1 image of box-2/)).toBeNull();
	});
});

describe("images", () => {
	it("removes the image of the box whose row it was, not the same one here", async () => {
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await openMenu(rowOf("busybox", "box-2"));
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Remove image" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("box-2");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Remove image" }),
		);
		await waitFor(() =>
			expect(mocks.imageRemove).toHaveBeenCalledWith({
				id: BOTH,
				box: SECOND.id,
			}),
		);
	});

	it("pulls again on the box of the row, and prunes only the box the filter shows", async () => {
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await openMenu(rowOf("busybox", "box-2"));
		await userEvent.click(screen.getByRole("menuitem", { name: "Pull again" }));
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Pull",
			}),
		);
		await waitFor(() =>
			expect(mocks.imagePull).toHaveBeenCalledWith(
				expect.objectContaining({ ref: "busybox:1.36", box: SECOND.id }),
			),
		);
	});

	it("prunes box by box what the list shows", async () => {
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await filterTo(/^box-2/);
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Prune 1 image",
			}),
		);
		await waitFor(() =>
			expect(mocks.imagePrune).toHaveBeenCalledWith({
				all: true,
				only: [BOTH],
				box: SECOND.id,
			}),
		);
		expect(mocks.imagePrune).toHaveBeenCalledTimes(1);
	});
});

describe("volumes", () => {
	it("deletes the volume on its box, and offers nothing that only this server can do", async () => {
		renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await openMenu(rowOf("web_data", "box-2"));
		expect(
			screen
				.getByRole("menuitem", { name: "Browse files (not on box-2 yet)" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		// the app of that name here must not be backed up from a row of box-2
		expect(screen.queryByRole("menuitem", { name: "Back up now" })).toBeNull();
		await userEvent.keyboard("{Escape}");
		const row = rowOf("cache", "box-2");
		expect(row.textContent).toContain("Not backed up");
		await openMenu(row);
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Delete volume…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("Delete cache on box-2?");
		await userEvent.type(within(dialog).getByRole("textbox"), "cache");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete volume" }),
		);
		await waitFor(() =>
			expect(mocks.volumeRemove).toHaveBeenCalledWith({
				name: "cache",
				confirm: "cache",
				box: SECOND.id,
			}),
		);
		// the volume of the same name here stays in the list
		await waitFor(() => expect(rowOf("cache", "neo-host")).toBeTruthy());
	});

	it("prunes each unused volume on its own box", async () => {
		renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("cache on box-2");
		await userEvent.type(within(dialog).getByRole("textbox"), "prune");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 2 volumes" }),
		);
		await waitFor(() => expect(mocks.volumeRemove).toHaveBeenCalledTimes(2));
		expect(mocks.volumeRemove.mock.calls.map((c) => c[0])).toEqual([
			{ name: "cache", confirm: "cache" },
			{ name: "cache", confirm: "cache", box: SECOND.id },
		]);
	});

	it("creates volumes here only", async () => {
		renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await filterTo(/^box-2/);
		expect(reasonOf(screen.getByRole("button", { name: "New volume" }))).toBe(
			"Creating volumes on box-2 comes in a later version.",
		);
	});
});

describe("networks", () => {
	it("cannot delete a network of another box", async () => {
		renderPage(<NetworksPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await openMenu(rowOf("scratch", "box-2"));
		expect(
			screen
				.getByRole("menuitem", { name: "Delete network (not on box-2 yet)" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		await userEvent.keyboard("{Escape}");
		await openMenu(rowOf("scratch", "neo-host"));
		expect(
			screen
				.getByRole("menuitem", { name: "Delete network…" })
				.getAttribute("aria-disabled"),
		).toBeNull();
	});
});

describe("the logs of a container on another box", () => {
	it("waits for the box while it is away, without asking for the log", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL, OFFLINE_SECOND]);
		mocks.containers.mockResolvedValue(away(CONTAINERS));
		renderPage(<ContainerLogsPage id={hex("b")} />);
		expect(
			await screen.findByText("Logs come back when box-2 is online."),
		).toBeTruthy();
		expect(mocks.stream).not.toHaveBeenCalled();
		// the last seen load and uptime are not the ones of now
		for (const label of ["CPU · Memory", "Uptime · Restarts"])
			expect(screen.getByText(label).parentElement?.textContent).toMatch(
				new RegExp(`^${label}-( · 0)?$`),
			);
		for (const name of ["Open shell", "Restart", "Stop"])
			expect(reasonOf(screen.getByRole("button", { name }))).toBe(
				"box-2 is offline.",
			);
	});

	it("says why a log is missing instead of showing an empty one", async () => {
		mocks.stream.mockImplementation(
			(_input: unknown, o: { onData: (event: LogEvent) => void }) => {
				queueMicrotask(() =>
					o.onData({
						kind: "snapshot",
						lines: [],
						problems: ["box-2 did not answer in time"],
					}),
				);
				return { unsubscribe: () => {} };
			},
		);
		renderPage(<ContainerLogsPage id={hex("b")} />);
		expect(
			await screen.findByText("box-2 did not answer in time"),
		).toBeTruthy();
		expect(screen.queryByText("No lines match")).toBeNull();
		expect(await screen.findByText("box-2")).toBeTruthy();
	});
});

describe("the pull dialog and a box that goes away", () => {
	it("stays on the box it shows and pulls nothing until that box is back", async () => {
		const queryClient = renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await openMenu(rowOf("busybox", "box-2"));
		await userEvent.click(screen.getByRole("menuitem", { name: "Pull again" }));
		const dialog = await screen.findByRole("dialog");
		await secondBox(queryClient, "offline");
		const where = within(dialog).getByRole("combobox", { name: "Pull on" });
		expect((where as HTMLSelectElement).value).toBe(SECOND.id);
		// a button with a reason is another element: ask again each time
		const pull = () => within(dialog).getByRole("button", { name: "Pull" });
		await waitFor(() => expect(reasonOf(pull())).toBe("box-2 is offline."));
		await userEvent.click(pull());
		await userEvent.type(
			within(dialog).getByRole("textbox", { name: "Image" }),
			"{Enter}",
		);
		expect(mocks.imagePull).not.toHaveBeenCalled();
		await secondBox(queryClient, "online");
		await waitFor(() => expect(reasonOf(pull())).toBeUndefined());
		await userEvent.click(pull());
		await waitFor(() =>
			expect(mocks.imagePull).toHaveBeenCalledWith(
				expect.objectContaining({ box: SECOND.id }),
			),
		);
	});

	it("does not move to this server when the box is removed", async () => {
		const queryClient = renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await filterTo(/^box-2/);
		await userEvent.click(screen.getByRole("button", { name: "Pull image" }));
		await screen.findByRole("dialog");
		// a panel that read its features before the page has no list of this server alone: the page reads it anew
		queryClient.removeQueries({ queryKey: ["docker", "images"], exact: true });
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.images.mockResolvedValue([IMAGES[0]]);
		await act(() => queryClient.refetchQueries());
		await waitFor(() =>
			expect(
				reasonOf(
					within(screen.getByRole("dialog")).getByRole("button", {
						name: "Pull",
					}),
				),
			).toBe("another computer is not connected any more."),
		);
		expect(mocks.imagePull).not.toHaveBeenCalled();
	});
});

describe("a volume of another box whose size is not known", () => {
	beforeEach(() => {
		mocks.volumes.mockResolvedValue(
			VOLUMES.map((v) => (v.box ? { ...v, sizeBytes: null } : v)),
		);
	});

	it("is not added up as nothing when volumes are pruned", async () => {
		renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByRole("table");
		// nor in the total above the list
		expect(screen.getByText("200 MB, box-2 not counted")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"These volumes and their data (some sizes are not known) will be deleted for good.",
		);
		expect(dialog.textContent).not.toContain("MB");
	});

	it("says so when the one volume is deleted", async () => {
		renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await openMenu(rowOf("cache", "box-2"));
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Delete volume…" }),
		);
		expect((await screen.findByRole("dialog")).textContent).toContain(
			"Nothing uses this volume. Its data (size not known) will be deleted for good.",
		);
	});
});

/** The page opened while box-2 is away. */
function awayAtFirst() {
	mocks.boxesList.mockResolvedValue([LOCAL, OFFLINE_SECOND]);
	mocks.containers.mockResolvedValue(away(CONTAINERS));
	mocks.images.mockResolvedValue(away(IMAGES));
	mocks.volumes.mockResolvedValue(away(VOLUMES));
}
const isOff = (el: HTMLElement) => el.hasAttribute("disabled");

describe("a prune dialog and a box that comes or goes", () => {
	it("does not take in a box that comes back: volumes", async () => {
		awayAtFirst();
		const queryClient = renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.type(within(dialog).getByRole("textbox"), "prune");
		await secondBox(queryClient, "online");
		expect(dialog.textContent).not.toContain("box-2");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 1 volume" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.volumeRemove.mock.calls.map((c) => c[0])).toEqual([
			{ name: "cache", confirm: "cache" },
		]);
	});

	it("deletes nothing while a box it showed is away: volumes", async () => {
		const queryClient = renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.type(within(dialog).getByRole("textbox"), "prune");
		await secondBox(queryClient, "offline");
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Delete 2 volumes" });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain("cache on box-2");
		expect(dialog.textContent).toContain("box-2 is offline. Nothing is done.");
		await userEvent.click(confirm());
		expect(mocks.volumeRemove).not.toHaveBeenCalled();
		await secondBox(queryClient, "online");
		await waitFor(() => expect(isOff(confirm())).toBe(false));
		await userEvent.click(confirm());
		await waitFor(() => expect(mocks.volumeRemove).toHaveBeenCalledTimes(2));
	});

	it("tries again with what could not be deleted only", async () => {
		mocks.volumeRemove.mockImplementation(async ({ box }: { box?: string }) => {
			if (box) throw new Error("volume is in use");
			return { ok: true };
		});
		renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.type(within(dialog).getByRole("textbox"), "prune");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 2 volumes" }),
		);
		await within(dialog).findByText(/1 of 2 deleted/);
		mocks.volumeRemove.mockClear();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 1 volume" }),
		);
		await waitFor(() =>
			expect(mocks.volumeRemove.mock.calls.map((c) => c[0])).toEqual([
				{ name: "cache", confirm: "cache", box: SECOND.id },
			]),
		);
	});

	it("does not take in a box that comes back: images", async () => {
		awayAtFirst();
		const queryClient = renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await secondBox(queryClient, "online");
		expect(within(dialog).queryByText("box-2")).toBeNull();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Prune 1 image" }),
		);
		await within(dialog).findByText(/freed/);
		expect(mocks.imagePrune.mock.calls.map((c) => c[0])).toEqual([
			{ all: true, only: [BOTH] },
		]);
	});

	it("prunes nothing while a box it showed is away: images", async () => {
		const queryClient = renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await secondBox(queryClient, "offline");
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Prune 2 images" });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain(
			"box-2 is offline. Nothing is pruned.",
		);
		// above the list, which may be long: not where it has to be scrolled to
		expect(dialog.textContent?.indexOf("box-2 is offline.")).toBeLessThan(
			dialog.textContent?.indexOf("All unused images") ?? -1,
		);
		await userEvent.click(confirm());
		expect(mocks.imagePrune).not.toHaveBeenCalled();
		await secondBox(queryClient, "online");
		await waitFor(() => expect(isOff(confirm())).toBe(false));
	});
});

const select = async (name: string) =>
	userEvent.click(
		screen.getByRole("checkbox", { name: new RegExp(`^Select ${name}`) }),
	);
const bulkStop = async () => {
	await userEvent.click(
		within(screen.getByRole("toolbar")).getByRole("button", { name: "Stop" }),
	);
	return screen.findByRole("dialog");
};

describe("a confirmation and a box that comes or goes", () => {
	it("stops nothing while one of the containers it showed is on a box that is away", async () => {
		const queryClient = renderPage(<ContainersPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByText("web-far");
		await select("web-far");
		const dialog = await bulkStop();
		await secondBox(queryClient, "offline");
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Stop 1 container" });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain("web-far (box-2)");
		expect(dialog.textContent).toContain("box-2 is offline. Nothing is done.");
		await userEvent.click(confirm());
		expect(mocks.action).not.toHaveBeenCalled();
		expect(screen.queryByText("0 containers stopped")).toBeNull();
		await secondBox(queryClient, "online");
		await waitFor(() => expect(isOff(confirm())).toBe(false));
		await userEvent.click(confirm());
		await waitFor(() =>
			expect(mocks.action.mock.calls.map((c) => c[0])).toEqual([
				{ id: hex("b"), action: "stop", box: SECOND.id },
			]),
		);
	});

	it("does not take in a container of a box that comes back", async () => {
		const queryClient = renderPage(<ContainersPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByText("web-far");
		await select("web-local");
		await select("web-far");
		await secondBox(queryClient, "offline");
		const dialog = await bulkStop();
		await secondBox(queryClient, "online");
		expect(dialog.textContent).not.toContain("web-far");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Stop 1 container" }),
		);
		await waitFor(() =>
			expect(mocks.action.mock.calls.map((c) => c[0])).toEqual([
				{ id: hex("a"), action: "stop" },
			]),
		);
	});

	it.each([
		{
			what: "a container",
			page: <ContainersPage />,
			row: "old-far",
			entry: "Remove container…",
			confirm: "Remove container",
			call: mocks.action,
		},
		{
			what: "an image",
			page: <ImagesPage />,
			row: "busybox",
			entry: "Remove image",
			confirm: "Remove image",
			call: mocks.imageRemove,
		},
		{
			what: "a volume",
			page: <VolumesPage />,
			row: "cache",
			entry: "Delete volume…",
			confirm: "Delete volume",
			call: mocks.volumeRemove,
		},
	])("does not remove $what of a box that went away", async (c) => {
		const queryClient = renderPage(c.page);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByRole("table");
		await waitFor(() => expect(rowOf(c.row, "box-2")).toBeTruthy());
		await openMenu(rowOf(c.row, "box-2"));
		await userEvent.click(screen.getByRole("menuitem", { name: c.entry }));
		const dialog = await screen.findByRole("dialog");
		const typed = within(dialog).queryByRole("textbox");
		if (typed) await userEvent.type(typed, c.row);
		await secondBox(queryClient, "offline");
		const confirm = () =>
			within(dialog).getByRole("button", { name: c.confirm });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain("box-2 is offline. Nothing is done.");
		await userEvent.click(confirm());
		expect(c.call).not.toHaveBeenCalled();
	});
});

describe("the result of a single action", () => {
	const stopFar = async () => {
		renderPage(<ContainersPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByText("web-far");
		await openMenu(rowOf("web-far", "box-2"));
		await userEvent.click(screen.getByRole("menuitem", { name: "Stop" }));
	};

	it("names the box of a container that was stopped", async () => {
		await stopFar();
		expect(await screen.findByText("web-far on box-2 stopped")).toBeTruthy();
	});

	it("names the box of a container that could not be stopped", async () => {
		mocks.action.mockRejectedValue(new Error("no answer"));
		await stopFar();
		expect(
			await screen.findByText("Could not stop web-far on box-2"),
		).toBeTruthy();
	});

	it.each([
		{
			page: <ContainersPage />,
			row: "old-far",
			entry: "Remove container…",
			confirm: "Remove container",
			said: "old-far on box-2 removed",
		},
		{
			page: <ImagesPage />,
			row: "busybox",
			entry: "Remove image",
			confirm: "Remove image",
			said: "busybox:1.36 on box-2 removed",
		},
	])("says '$said'", async (c) => {
		renderPage(c.page);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByRole("table");
		await waitFor(() => expect(rowOf(c.row, "box-2")).toBeTruthy());
		await openMenu(rowOf(c.row, "box-2"));
		await userEvent.click(screen.getByRole("menuitem", { name: c.entry }));
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: c.confirm,
			}),
		);
		expect(await screen.findByText(c.said)).toBeTruthy();
	});
});

describe("two rows of one name", () => {
	const control = (role: "button" | "checkbox", name: string) =>
		screen.getByRole(role, { name });

	it.each([
		{ view: "a table", wide: true },
		{ view: "a phone list", wide: false },
	])("are told apart by the names of their controls in $view", async (c) => {
		mockViewport(c.wide);
		renderPage(<ContainersPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByText("web-far");
		expect(control("checkbox", "Select web-far on box-2")).toBeTruthy();
		expect(control("button", "Actions for web-far on box-2")).toBeTruthy();
		expect(control("checkbox", "Select web-local")).toBeTruthy();
		expect(control("button", "Actions for web-local")).toBeTruthy();
	});

	it.each([
		{ list: "volumes", page: <VolumesPage />, name: "cache" },
		{ list: "images", page: <ImagesPage />, name: "busybox" },
		{ list: "networks", page: <NetworksPage />, name: "scratch" },
	])("are told apart in the list of $list", async (c) => {
		renderPage(c.page);
		await screen.findByRole("group", { name: "Filter by box" });
		expect(
			await screen.findByRole("button", {
				name: `Actions for ${c.name} on box-2`,
			}),
		).toBeTruthy();
		expect(control("button", `Actions for ${c.name}`)).toBeTruthy();
	});
});

describe("a prune that fails on the second box", () => {
	it("says what was already removed before it", async () => {
		mocks.imagePrune.mockImplementation(async ({ box }: { box?: string }) => {
			if (box) throw new Error("box-2 is offline.");
			return { removed: ["x"], reclaimedBytes: 4_000_000 };
		});
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Prune 2 images" }),
		);
		await within(dialog).findByText("Could not prune");
		expect(dialog.textContent).toContain(
			"box-2: box-2 is offline. Before that, 1 image was removed from neo-host (",
		);
		expect(dialog.textContent).toContain(" freed).");
	});
});

describe("a second try of a prune that failed on the second box", () => {
	it("still names what the first try left out", async () => {
		let offline = true;
		mocks.imagePrune.mockImplementation(async ({ box }: { box?: string }) => {
			if (box && offline) throw new Error("box-2 is offline.");
			// this server's image stays
			return { removed: box ? [BOTH] : [], reclaimedBytes: 0 };
		});
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Prune 2 images" }),
		);
		await within(dialog).findByText("Could not prune");
		expect(dialog.textContent).toContain(
			"Not removed: busybox:1.36 (still there).",
		);
		offline = false;
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Prune 1 image" }),
		);
		await within(dialog).findByText(/freed/);
		expect(dialog.textContent).toContain(
			"Not removed: busybox:1.36 (still there).",
		);
	});
});

describe("building an image with the filter on another box", () => {
	it("is off, with the reason", async () => {
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await filterTo(/^box-2/);
		expect(
			reasonOf(screen.getByRole("button", { name: "From Dockerfile" })),
		).toBe("Building images on box-2 comes in a later version.");
		await filterTo(/^neo-host/);
		expect(
			reasonOf(screen.getByRole("button", { name: "From Dockerfile" })),
		).toBeUndefined();
	});
});

describe("what the texts say with a second box", () => {
	it("names the box whose stacks get a pulled image", async () => {
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await openMenu(rowOf("busybox", "box-2"));
		await userEvent.click(screen.getByRole("menuitem", { name: "Pull again" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"docker pull, then it is available to every stack on box-2",
		);
	});

	it("does not count the images of an away box as reclaimable", async () => {
		awayAtFirst();
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		expect(
			await screen.findByText(
				`${formatSize(4_000_000)} reclaimable, box-2 not counted`,
			),
		).toBeTruthy();
	});

	it("says a log waits for an answer when the box is online but gave none", async () => {
		mocks.containers.mockResolvedValue(away(CONTAINERS));
		renderPage(<ContainerLogsPage id={hex("b")} />);
		expect(
			await screen.findByText("Logs come back when box-2 answers again."),
		).toBeTruthy();
		expect(mocks.stream).not.toHaveBeenCalled();
	});
});

describe("an entry of another box that is no longer what the dialog showed", () => {
	it("stops nothing when a container is gone from a box that is online", async () => {
		const queryClient = renderPage(<ContainersPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await screen.findByText("web-far");
		await select("web-far");
		const dialog = await bulkStop();
		mocks.containers.mockResolvedValue([CONTAINERS[0], CONTAINERS[2]]);
		await act(() => queryClient.refetchQueries());
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Stop 1 container" });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain(
			"web-far (box-2) changed since this was opened. Nothing is done.",
		);
	});

	it("prunes nothing when the box is removed under the dialog", async () => {
		const queryClient = renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		await screen.findByRole("dialog");
		queryClient.removeQueries({ queryKey: ["docker", "images"], exact: true });
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.images.mockResolvedValue([IMAGES[0]]);
		await act(() => queryClient.refetchQueries());
		const confirm = () =>
			within(screen.getByRole("dialog")).getByRole("button", {
				// what is gone with its box is not counted
				name: "Prune 1 image",
			});
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(screen.getByRole("dialog").textContent).toContain(
			"busybox:1.36 on another computer changed since this was opened. Nothing is pruned.",
		);
		expect(mocks.imagePrune).not.toHaveBeenCalled();
	});
});

describe("with one box, a volume of unknown size", () => {
	const local = [
		volume({ name: "cache" }),
		volume({ name: "blob", sizeBytes: null }),
	];
	beforeEach(() => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.volumes.mockResolvedValue(local);
	});
	const open = async () => {
		renderPage(<VolumesPage />);
		await screen.findByRole("table");
	};

	it("is not counted as nothing above the list or in the prune", async () => {
		await open();
		expect(
			screen.getByText("200 MB on this host, some sizes not known"),
		).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"(some sizes are not known) will be deleted for good.",
		);
		expect(dialog.textContent).not.toContain("MB");
	});

	it("says so when that volume is deleted, and above a list with no size", async () => {
		mocks.volumes.mockResolvedValue([local[1]]);
		await open();
		expect(screen.getByText("sizes not known")).toBeTruthy();
		await openMenu(screen.getAllByRole("row")[1] as HTMLElement);
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Delete volume…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("Its data (size not known)");
		expect(dialog.textContent).not.toContain("—");
	});
});

describe("with one box, a confirmation whose entries change while it is open", () => {
	const LOCALS = [
		container({ id: hex("a"), name: "web-local" }),
		container({ id: hex("e"), name: "db-local" }),
		container({ id: hex("f"), name: "old-local", state: "exited" }),
	];
	beforeEach(() => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.containers.mockResolvedValue(LOCALS);
		mocks.images.mockResolvedValue([IMAGES[0]]);
		mocks.volumes.mockResolvedValue([VOLUMES[0]]);
	});
	const again = (queryClient: QueryClient) =>
		act(() => queryClient.refetchQueries());
	const openBulk = async () => {
		const queryClient = renderPage(<ContainersPage />);
		await screen.findByRole("table");
		await select("web-local");
		await select("db-local");
		return { queryClient, dialog: await bulkStop() };
	};

	it("names a container that is gone, and says in the result that it was left", async () => {
		const { queryClient, dialog } = await openBulk();
		mocks.containers.mockResolvedValue([LOCALS[1]]);
		await again(queryClient);
		await within(dialog).findByText("web-local (gone), db-local");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Stop 1 container" }),
		);
		await waitFor(() =>
			expect(mocks.action.mock.calls.map((c) => c[0])).toEqual([
				{ id: hex("e"), action: "stop" },
			]),
		);
		expect(
			await screen.findByText("Not stopped: web-local (gone)."),
		).toBeTruthy();
	});

	it("is off, not '0 containers', when all of them are gone", async () => {
		const { queryClient, dialog } = await openBulk();
		mocks.containers.mockResolvedValue([]);
		await again(queryClient);
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Stop 2 containers" });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain(
			"None of them is there any more. Nothing is done.web-local (gone), db-local (gone)",
		);
		expect(dialog.textContent).not.toContain("0 containers");
		await userEvent.click(confirm());
		expect(mocks.action).not.toHaveBeenCalled();
	});

	it.each([
		{
			what: "a container that is gone",
			page: <ContainersPage />,
			row: "old-local",
			entry: "Remove container…",
			confirm: "Remove container",
			change: () => mocks.containers.mockResolvedValue([LOCALS[0]]),
			why: "old-local is gone.",
		},
		{
			what: "a container that runs again",
			page: <ContainersPage />,
			row: "old-local",
			entry: "Remove container…",
			confirm: "Remove container",
			change: () =>
				mocks.containers.mockResolvedValue([
					{ ...LOCALS[2], state: "running" },
				]),
			why: "old-local is running again.",
		},
		{
			what: "an image that is in use",
			page: <ImagesPage />,
			row: "busybox",
			entry: "Remove image",
			confirm: "Remove image",
			change: () =>
				mocks.images.mockResolvedValue([{ ...IMAGES[0], containers: 1 }]),
			why: "busybox:1.36 is in use.",
		},
		{
			what: "a volume that was made again",
			page: <VolumesPage />,
			row: "cache",
			entry: "Delete volume…",
			confirm: "Delete volume",
			change: () =>
				mocks.volumes.mockResolvedValue([{ ...VOLUMES[0], createdAt: 1 }]),
			why: "cache is another one now.",
		},
	])("removes nothing for $what", async (c) => {
		const queryClient = renderPage(c.page);
		await screen.findByRole("table");
		const named = within(screen.getByRole("table")).getByText(c.row);
		await openMenu(named.closest("tr") as HTMLElement);
		await userEvent.click(screen.getByRole("menuitem", { name: c.entry }));
		const dialog = await screen.findByRole("dialog");
		const typed = within(dialog).queryByRole("textbox");
		if (typed) await userEvent.type(typed, c.row);
		c.change();
		await again(queryClient);
		const confirm = () =>
			within(dialog).getByRole("button", { name: c.confirm });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain(`${c.why} Nothing is done.`);
	});
});

describe("with one box, the volumes a prune dialog showed", () => {
	const cache = volume({ name: "cache" });
	const logs = volume({ name: "logs" });
	const late = volume({ name: "late", inUse: true });
	beforeEach(() => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.volumes.mockResolvedValue([cache, logs, late]);
	});
	const openPrune = async () => {
		const queryClient = renderPage(<VolumesPage />);
		await screen.findByRole("table");
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.type(within(dialog).getByRole("textbox"), "prune");
		const change = async (list: DockerVolume[]) => {
			mocks.volumes.mockResolvedValue(list);
			await act(() => queryClient.refetchQueries());
		};
		return { dialog, change };
	};
	const removed = () => mocks.volumeRemove.mock.calls.map((c) => c[0]);

	it("are not joined by one that becomes unused", async () => {
		const { dialog, change } = await openPrune();
		await change([cache, logs, { ...late, inUse: false }]);
		expect(dialog.textContent).not.toContain("late");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 2 volumes" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(removed()).toEqual([
			{ name: "cache", confirm: "cache" },
			{ name: "logs", confirm: "logs" },
		]);
	});

	it.each([
		{ how: "gone", now: [cache] },
		{ how: "in use", now: [cache, { ...logs, inUse: true }] },
	])("leave one that is $how, and the result says so", async (c) => {
		const { dialog, change } = await openPrune();
		await change(c.now);
		await waitFor(() =>
			expect(dialog.textContent).toContain(`Not deleted: logs (${c.how}).`),
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 1 volume" }),
		);
		expect(await screen.findByText("cache deleted")).toBeTruthy();
		expect(screen.getByText(`Not deleted: logs (${c.how}).`)).toBeTruthy();
		expect(removed()).toEqual([{ name: "cache", confirm: "cache" }]);
	});

	it("leave one out, and a second try still says so", async () => {
		mocks.volumeRemove.mockImplementationOnce(async () => {
			throw new Error("busy");
		});
		const { dialog, change } = await openPrune();
		await change([cache, { ...logs, inUse: true }]);
		await within(dialog).findByRole("button", { name: "Delete 1 volume" });
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 1 volume" }),
		);
		await within(dialog).findByText(/0 of 1 deleted/);
		expect(dialog.textContent).toContain("Not deleted: logs (in use).");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 1 volume" }),
		);
		expect(await screen.findByText("cache deleted")).toBeTruthy();
		expect(screen.getByText("Not deleted: logs (in use).")).toBeTruthy();
	});

	it("are all gone: the confirm is off and says why", async () => {
		const { dialog, change } = await openPrune();
		await change([]);
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Delete 2 volumes" });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain(
			"None of them is there any more. Nothing is done.Not deleted: cache (gone), logs (gone).",
		);
		expect(dialog.textContent).not.toContain("0 volumes");
	});
});

describe("with one box, the images a prune dialog showed", () => {
	const [A, B, C] = ["a", "b", "c"].map((x) => `sha256:${hex(x)}`) as [
		string,
		string,
		string,
	];
	const first = image({ id: A, repo: "first", tag: "1" });
	const second = image({ id: B, repo: "second", tag: "1" });
	const late = image({ id: C, repo: "late", tag: "1", containers: 1 });
	beforeEach(() => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.images.mockResolvedValue([first, second, late]);
	});
	const openPrune = async () => {
		const queryClient = renderPage(<ImagesPage />);
		await screen.findByRole("table");
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		const change = async (list: ImageInfo[]) => {
			mocks.images.mockResolvedValue(list);
			await act(() => queryClient.refetchQueries());
		};
		return { dialog, change };
	};
	const sent = () => mocks.imagePrune.mock.calls.map((c) => c[0]);

	it("are not joined by one that becomes unused", async () => {
		const { dialog, change } = await openPrune();
		await change([first, second, { ...late, containers: 0 }]);
		expect(dialog.textContent).not.toContain("late");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Prune 2 images" }),
		);
		await within(dialog).findByText("1 B freed");
		expect(sent()).toEqual([{ all: true, only: [A, B] }]);
	});

	it.each([
		{ how: "gone", now: [first] },
		{ how: "in use", now: [first, { ...second, containers: 1 }] },
	])("leave one that is $how, and the result says so", async (c) => {
		const { dialog, change } = await openPrune();
		await change(c.now);
		await within(dialog).findByText(`second:1 (${c.how})`);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Prune 1 image" }),
		);
		await within(dialog).findByText("1 B freed");
		expect(dialog.textContent).toContain(`Not removed: second:1 (${c.how}).`);
		expect(sent()).toEqual([{ all: true, only: [A] }]);
	});

	it("says which one the server left", async () => {
		mocks.imagePrune.mockResolvedValue({ removed: [A], reclaimedBytes: 1 });
		const { dialog } = await openPrune();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Prune 2 images" }),
		);
		await within(dialog).findByText("1 B freed");
		expect(dialog.textContent).toContain(
			"Not removed: second:1 (still there).",
		);
	});

	it("are all gone: the prune is off and says why", async () => {
		const { dialog, change } = await openPrune();
		await change([]);
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Prune 2 images" });
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain(
			"None of them is there any more. Nothing is pruned.",
		);
		expect(sent()).toEqual([]);
	});
});

describe("the window's From Dockerfile and the filter by box", () => {
	it("is told which box the page shows, and told again when that ends", async () => {
		const say = vi.fn();
		renderPage(
			<NoBuildContext.Provider value={say}>
				<ImagesPage />
			</NoBuildContext.Provider>,
		);
		await screen.findByRole("group", { name: "Filter by box" });
		await filterTo(/^box-2/);
		await waitFor(() => expect(say).toHaveBeenLastCalledWith("box-2"));
		await filterTo(/^All boxes/);
		await waitFor(() => expect(say).toHaveBeenLastCalledWith(undefined));
	});
});

describe("the image prune on a phone", () => {
	it("puts the box under the image's name: beside it the row is wider than the screen", async () => {
		mockViewport(false);
		renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("box-2").closest(".name-2")).toBeTruthy();
	});
});

const PG = `sha256:${hex("1")}`;
const OLD = `sha256:${hex("2")}`;
/** One image with two names; the container was made from the first. */
const twoNames = (o: Partial<ImageInfo> = {}) => [
	image({ id: PG, repo: "postgres", tag: "16", containers: 1, ...o }),
	image({ id: PG, repo: "postgres", tag: "latest", ...o }),
];
const lonely = image({ id: OLD, repo: "lonely", tag: "1" });
const HERE = { where: "this server", at: {} };
const THERE = { where: "box-2", at: FAR };
const WHERE = [HERE, THERE];

const openImages = async () => {
	const queryClient = renderPage(<ImagesPage />);
	await screen.findByRole("group", { name: "Filter by box" });
	await screen.findByRole("table");
	const change = async (list: ImageInfo[]) => {
		mocks.images.mockResolvedValue(list);
		await act(() => queryClient.refetchQueries());
	};
	return { queryClient, change };
};
const pruneDialog = async () => {
	await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
	return screen.findByRole("dialog");
};
const prunes = () => mocks.imagePrune.mock.calls.map((c) => c[0]);

describe("an image with several names in the prune", () => {
	it.each(WHERE)(
		"is not offered while one of them is in use, and does not hold up the rest: $where",
		async ({ at }) => {
			mocks.images.mockResolvedValue([lonely, ...twoNames(at)]);
			await openImages();
			const dialog = await pruneDialog();
			expect(dialog.textContent).not.toContain("postgres");
			expect(dialog.textContent).not.toContain("Nothing is pruned");
			await userEvent.click(
				within(dialog).getByRole("button", { name: "Prune 1 image" }),
			);
			await within(dialog).findByText(/freed/);
			expect(prunes()).toEqual([{ all: true, only: [OLD] }]);
		},
	);

	it.each(WHERE)(
		"is not offered when the used name was another image's before: $where",
		async ({ at }) => {
			// `app:latest` moved to a new image; the container still runs the old one, which lost the name
			mocks.images.mockResolvedValue([
				image({ id: PG, repo: "app", tag: "latest", containers: 1, ...at }),
				image({ id: PG, repo: "app", tag: "v2", ...at }),
				image({ id: OLD, repo: null, tag: null, ...at }),
			]);
			await openImages();
			const dialog = await pruneDialog();
			expect(dialog.textContent).not.toContain("app:v2");
			expect(dialog.textContent).not.toContain("Nothing is pruned");
			await userEvent.click(
				within(dialog).getByRole("button", { name: "Prune 1 image" }),
			);
			await within(dialog).findByText(/freed/);
			expect(prunes()).toEqual([
				{ all: true, only: [OLD], ...("box" in at ? { box: at.box } : {}) },
			]);
		},
	);

	const unusedPair = (at: Partial<ImageInfo>) =>
		twoNames(at).map((i) => ({ ...i, containers: 0 }));

	it("is left alone on this server when one name comes into use", async () => {
		mocks.images.mockResolvedValue([lonely, ...unusedPair({})]);
		const { change } = await openImages();
		const dialog = await pruneDialog();
		await change([lonely, ...twoNames()]);
		await within(dialog).findByText("postgres:latest (in use)");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Prune 1 image" }),
		);
		await within(dialog).findByText(/freed/);
		expect(prunes()).toEqual([{ all: true, only: [OLD] }]);
	});

	it("stops the prune of box-2 when one name comes into use there", async () => {
		mocks.images.mockResolvedValue([lonely, ...unusedPair(FAR)]);
		const { change } = await openImages();
		const dialog = await pruneDialog();
		await change([lonely, ...twoNames(FAR)]);
		await waitFor(() =>
			expect(dialog.textContent).toContain(
				"postgres:16 on box-2 changed since this was opened. Nothing is pruned.",
			),
		);
		expect(prunes()).toEqual([]);
	});

	it("leaves 'Prune unused' off, and claims no space, when that is all there is", async () => {
		mocks.images.mockResolvedValue(twoNames(FAR));
		await openImages();
		expect(isOff(screen.getByRole("button", { name: "Prune unused" }))).toBe(
			true,
		);
		expect(screen.getByText(`${formatSize(0)} reclaimable`)).toBeTruthy();
	});

	it.each([
		{ ...HERE, entry: "In use by 1 container" },
		{ ...THERE, entry: "In use by 1 container" },
	])("cannot be removed by its other name: $where", async ({ at, entry }) => {
		mocks.images.mockResolvedValue(twoNames(at));
		await openImages();
		const row = screen.getByText(":latest").closest("tr") as HTMLElement;
		await openMenu(row);
		expect(
			screen
				.getByRole("menuitem", { name: entry })
				.hasAttribute("data-disabled"),
		).toBe(true);
	});
});

describe("'Remove image' and the names of the image", () => {
	const named = (tag: string, at: Partial<ImageInfo>, containers = 0) =>
		image({ id: PG, repo: "local/app", tag, containers, ...at });
	const openRemove = async (at: Partial<ImageInfo>) => {
		mocks.images.mockResolvedValue([named("b4", at)]);
		const { change } = await openImages();
		await openMenu(screen.getByText(":b4").closest("tr") as HTMLElement);
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Remove image" }),
		);
		const dialog = await screen.findByRole("dialog");
		const confirm = () =>
			within(dialog).getByRole("button", { name: "Remove image" });
		// the names it had when the dialog opened are no reason
		expect(isOff(confirm())).toBe(false);
		return { dialog, confirm, change };
	};

	it.each([
		{ ...HERE, why: "local/app:b4 is tagged again." },
		{ ...THERE, why: "local/app:b4 on box-2 changed since this was opened." },
	])("removes nothing when a name was added: $where", async ({ at, why }) => {
		const { dialog, confirm, change } = await openRemove(at);
		await change([named("b4", at), named("latest", at)]);
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain(`${why} Nothing is done.`);
		await userEvent.click(confirm());
		expect(mocks.imageRemove).not.toHaveBeenCalled();
	});

	it("removes nothing when another name of the image comes into use", async () => {
		const { dialog, confirm, change } = await openRemove({});
		await change([named("b3", {}, 1), named("b4", {})]);
		await waitFor(() => expect(isOff(confirm())).toBe(true));
		expect(dialog.textContent).toContain(
			"local/app:b4 is in use. Nothing is done.",
		);
	});
});

describe("the pull dialog's name for a box that is removed", () => {
	it("is the box that was chosen in it, not the one it opened on", async () => {
		const queryClient = renderPage(<ImagesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Pull image" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.selectOptions(
			within(dialog).getByRole("combobox", { name: "Pull on" }),
			SECOND.id,
		);
		mocks.boxesList.mockResolvedValue([LOCAL]);
		await act(() => queryClient.refetchQueries());
		await waitFor(() =>
			expect(
				reasonOf(within(dialog).getByRole("button", { name: "Pull" })),
			).toBe("box-2 is not connected any more."),
		);
		expect(
			within(dialog).getByRole("option", { name: "box-2 (removed)" }),
		).toBeTruthy();
	});
});

describe("a bulk action that fails in part", () => {
	it("still says what it left out", async () => {
		const locals = [
			container({ id: hex("a"), name: "web-local" }),
			container({ id: hex("e"), name: "db-local" }),
		];
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.containers.mockResolvedValue(locals);
		mocks.action.mockRejectedValue(new Error("the host refused"));
		const queryClient = renderPage(<ContainersPage />);
		await screen.findByRole("table");
		await select("web-local");
		await select("db-local");
		const dialog = await bulkStop();
		mocks.containers.mockResolvedValue([locals[1]]);
		await act(() => queryClient.refetchQueries());
		await userEvent.click(
			await within(dialog).findByRole("button", { name: "Stop 1 container" }),
		);
		await within(dialog).findByText(
			"1 of 1 could not be stopped. db-local: the host refused. Not stopped: web-local (gone).",
		);
	});
});

describe("the volume prune's sentence about what is unused", () => {
	it("does not count an entry that is in use by now, and names it after", async () => {
		const queryClient = renderPage(<VolumesPage />);
		await screen.findByRole("group", { name: "Filter by box" });
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		mocks.volumes.mockResolvedValue(
			VOLUMES.map((v) => (v.box ? { ...v, inUse: true } : v)),
		);
		await act(() => queryClient.refetchQueries());
		await waitFor(() =>
			expect(dialog.textContent).toContain("Changed: cache on box-2 (in use)."),
		);
		expect(dialog.textContent).toContain(
			"cache is not used by any container and does not belong to a stack.",
		);
		expect(dialog.textContent).toContain(
			"This volume and its data (200 MB) will be deleted for good.",
		);
	});
});

describe("an unused image with two names", () => {
	const pair = (at: Partial<ImageInfo> = {}) =>
		twoNames(at).map((i) => ({ ...i, containers: 0 }));

	// Docker refuses to remove an id that has more than one name
	it.each(WHERE)(
		"says why it cannot be removed by itself: $where",
		async ({ at }) => {
			mocks.images.mockResolvedValue(pair(at));
			await openImages();
			await openMenu(screen.getByText(":latest").closest("tr") as HTMLElement);
			expect(
				screen
					.getByRole("menuitem", {
						name: "Has 2 names: Prune unused removes them",
					})
					.hasAttribute("data-disabled"),
			).toBe(true);
		},
	);

	it("is one image in the prune and in the sizes", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		mocks.images.mockResolvedValue([lonely, ...pair()]);
		renderPage(<ImagesPage />);
		await screen.findByRole("table");
		const both = formatSize(8_000_000);
		expect(screen.getByText(`${both} reclaimable`)).toBeTruthy();
		expect(screen.getByText(new RegExp(`^${both} on`))).toBeTruthy();
		const dialog = await pruneDialog();
		expect(dialog.textContent).toContain(
			"2 images are not used by any container",
		);
		expect(within(dialog).getByRole("button", { name: "Prune 2 images" }));
		expect(dialog.textContent).toContain(`Reclaimable space${both}`);
	});
});

describe("the figures of a prune with an entry that changed", () => {
	it("do not count it: images of another box", async () => {
		mocks.images.mockResolvedValue([
			image({ id: PG, repo: "postgres", tag: "16", ...FAR }),
			image({ id: OLD, repo: "lonely", tag: "1", ...FAR }),
		]);
		const { change } = await openImages();
		const dialog = await pruneDialog();
		await change([
			image({ id: PG, repo: "postgres", tag: "16", containers: 1, ...FAR }),
			image({ id: OLD, repo: "lonely", tag: "1", ...FAR }),
		]);
		await within(dialog).findByText("postgres:16 (in use)");
		expect(dialog.textContent).toContain(
			"1 image is not used by any container",
		);
		expect(within(dialog).getByRole("button", { name: "Prune 1 image" }));
		expect(dialog.textContent).toContain(
			`Reclaimable space${formatSize(4_000_000)}`,
		);
	});
});

describe("a volume prune while it runs", () => {
	it("does not call a volume it is deleting itself gone", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		const cache = volume({ name: "cache" });
		const logs = volume({ name: "logs" });
		mocks.volumes.mockResolvedValue([cache, logs]);
		let release = () => {};
		mocks.volumeRemove.mockImplementation(
			({ name }: { name: string }) =>
				new Promise((resolve) => {
					if (name === "cache") resolve({ ok: true });
					else release = () => resolve({ ok: true });
				}),
		);
		const queryClient = renderPage(<VolumesPage />);
		await screen.findByRole("table");
		await userEvent.click(screen.getByRole("button", { name: "Prune unused" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.type(within(dialog).getByRole("textbox"), "prune");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Delete 2 volumes" }),
		);
		mocks.volumes.mockResolvedValue([logs]);
		await act(() => queryClient.refetchQueries());
		// the list behind the dialog has read the new state
		await waitFor(() =>
			expect(document.querySelectorAll("tbody tr")).toHaveLength(1),
		);
		expect(dialog.textContent).not.toContain("(gone)");
		expect(dialog.textContent).not.toContain("Not deleted");
		expect(within(dialog).getByRole("button", { name: /Delete 2 volumes/ }));
		release();
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});
});
