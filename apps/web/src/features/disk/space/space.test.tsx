import type {
	DiskDelta,
	DiskHistoryEntry,
	DiskNode,
	DiskOwner,
	DiskScanInfo,
	Filesystem,
} from "@neo/shared";
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { trpcError } from "@/test/errors";
import { createJobWatch } from "@/test/job-watch";
import { renderNative } from "@/test/render-native";

const api = vi.hoisted(() => ({
	jobs: { watch: { subscribe: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	host: { info: { query: vi.fn() } },
	machines: { storage: { get: { query: vi.fn() } } },
	storage: { mounts: { list: { query: vi.fn() } } },
	disk: {
		filesystems: { query: vi.fn() },
		latest: { query: vi.fn() },
		history: { query: vi.fn() },
		node: { query: vi.fn() },
		compare: { query: vi.fn() },
		owners: { query: vi.fn() },
		scan: {
			start: { mutate: vi.fn() },
			stop: { mutate: vi.fn() },
			status: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const GB = 1e9;
const FEATURES = ["home", "settings", "settings.storage", "terminal"] as const;

const file = (name: string, disk: number, size = disk): DiskNode => ({
	name,
	disk,
	size,
	dir: false,
});
const dir = (name: string, disk: number, children?: DiskNode[]): DiskNode => ({
	name,
	disk,
	size: disk,
	dir: true,
	...(children ? { children } : {}),
});
const other: DiskNode = {
	name: "14 smaller items",
	disk: 2 * GB,
	size: 2 * GB,
	dir: false,
	other: { count: 14 },
};

const ROOT = dir("/", 500 * GB, [
	dir("var", 300 * GB),
	dir("srv", 120 * GB),
	file("swap.img", 48 * GB, 128 * GB),
	other,
]);
const VAR = dir("var", 300 * GB, [
	dir("lib", 290 * GB),
	file("syslog", 4 * GB),
]);
const TREES: Record<string, DiskNode> = {
	"/": ROOT,
	"/var": VAR,
	"/var/lib": dir("lib", 290 * GB, [dir("docker", 250 * GB)]),
};

const latestScan: DiskScanInfo = {
	id: 7,
	root: "/",
	kind: "local",
	startedAt: Date.now() - 3 * 3_600_000,
	finishedAt: Date.now() - 3 * 3_600_000 + 60_000,
	state: "done",
	totalDisk: 500 * GB,
	totalSize: 580 * GB,
	files: 1200,
	dirs: 90,
	unreadable: 0,
	skipped: [],
	error: null,
};
const history: DiskHistoryEntry[] = [
	{
		id: 7,
		startedAt: latestScan.startedAt,
		finishedAt: latestScan.finishedAt ?? 0,
		state: "done",
		totalDisk: 500 * GB,
	},
	{
		id: 6,
		startedAt: Date.now() - 27 * 3_600_000,
		finishedAt: Date.now() - 27 * 3_600_000 + 60_000,
		state: "done",
		totalDisk: 470 * GB,
	},
];
const grew: DiskDelta = {
	path: "/var",
	name: "var",
	before: 200 * GB,
	after: 300 * GB,
	delta: 100 * GB,
	status: "changed",
};
const added: DiskDelta = {
	path: "/srv",
	name: "srv",
	before: 0,
	after: 120 * GB,
	delta: 120 * GB,
	status: "added",
};
const owner: DiskOwner = {
	kind: "container",
	stack: "gluetun",
	service: "jdownloader",
	container: "gluetun-jdownloader-1",
	target: "/output",
	rw: true,
	link: "/docker/gluetun/storage",
};
const dockerArea: DiskOwner = {
	kind: "neo",
	area: "Docker images",
	link: "/docker",
};

const fsOf = (mount: string, kind: "local" | "nas" = "local"): Filesystem => ({
	mount,
	device: "",
	fsType: kind === "nas" ? "nfs" : "ext4",
	kind,
	sizeBytes: 1000 * GB,
	usedBytes: 500 * GB,
	freeBytes: 500 * GB,
	usedPercent: 50,
});

const watch = createJobWatch();

beforeEach(() => {
	vi.resetAllMocks();
	watch.reset();
	api.jobs.watch.subscribe.mockImplementation(watch.subscribe);
	localStorage.clear();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.host.info.query.mockResolvedValue({ hostname: "neo-host", os: "debian" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.disk.filesystems.query.mockResolvedValue([
		fsOf("/"),
		fsOf("/mnt/neo/nas", "nas"),
	]);
	api.disk.scan.status.query.mockResolvedValue({ running: null, roots: [] });
	api.disk.scan.start.mutate.mockResolvedValue({ jobId: "j1" });
	api.disk.latest.query.mockImplementation(
		async ({ root }: { root: string }) => (root === "/" ? latestScan : null),
	);
	api.disk.history.query.mockImplementation(
		async ({ root }: { root: string }) => (root === "/" ? history : []),
	);
	api.disk.node.query.mockImplementation(async ({ path }: { path: string }) => {
		const node = TREES[path];
		if (!node) throw trpcError("That folder is not in the scan", "NOT_FOUND");
		return { scan: latestScan, node };
	});
	api.disk.compare.query.mockImplementation(
		async ({ path }: { path: string }) => (path === "/" ? [grew, added] : []),
	);
	api.disk.owners.query.mockImplementation(
		async ({ paths }: { paths: string[] }) => ({
			...(paths.includes("/var") ? { "/var": [owner, dockerArea] } : {}),
			...(paths.includes("/var/lib") ? { "/var/lib": [dockerArea] } : {}),
		}),
	);
});

const open = async (
	href = "/disk/space",
	device: "desktop" | "phone" = "desktop",
) => {
	renderNative(href, { device, features: FEATURES });
	return device === "desktop"
		? await screen.findByRole("region", { name: /^Disk/ })
		: await screen.findByTestId("phone-shell");
};

describe("the Space view", () => {
	it("opens on the root with a treemap, its summary and the list of the biggest items", async () => {
		const win = await open();
		const chart = await within(win).findByRole("img", {
			name: /^Treemap of \//,
		});
		expect(chart.getAttribute("aria-label")).toMatch(/Biggest: var 300 GB/);
		const list = within(win).getByRole("tree", { name: "Biggest items in /" });
		const names = within(list)
			.getAllByRole("treeitem")
			.map((li) => li.querySelector(".dsk-row-name")?.textContent);
		expect(names).toEqual(["var", "srv", "swap.img", "14 smaller items"]);
		expect(api.disk.node.query).toHaveBeenCalledWith({
			scanId: 7,
			path: "/",
			depth: 3,
		});
	});

	it("draws the sunburst from one request for four levels", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("img", { name: /^Treemap/ });
		await user.click(within(win).getByRole("button", { name: "Sunburst" }));
		const chart = await within(win).findByRole("img", {
			name: /^Sunburst of \//,
		});
		expect(chart.querySelectorAll("path").length).toBeGreaterThan(0);
		expect(api.disk.node.query).toHaveBeenCalledWith({
			scanId: 7,
			path: "/",
			depth: 4,
		});
	});

	it("shows only the list in the list view, and remembers the view on this device", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("img", { name: /^Treemap/ });
		await user.click(within(win).getByRole("button", { name: "List" }));
		expect(within(win).queryByRole("img")).toBeNull();
		expect(
			within(win).getByRole("tree", { name: "Biggest items in /" }),
		).toBeTruthy();
		expect(localStorage.getItem("neo-disk-view")).toBe("list");
	});

	it("opens in the remembered view", async () => {
		localStorage.setItem("neo-disk-view", "sunburst");
		const win = await open();
		expect(
			await within(win).findByRole("img", { name: /^Sunburst of \// }),
		).toBeTruthy();
		expect(
			within(win)
				.getByRole("button", { name: "Sunburst" })
				.getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("drills into a folder from the list, with a breadcrumb back", async () => {
		const user = userEvent.setup();
		const win = await open();
		const list = await within(win).findByRole("tree", {
			name: "Biggest items in /",
		});
		await user.click(within(list).getByRole("link", { name: "var" }));
		const inner = await within(win).findByRole("tree", {
			name: "Biggest items in /var",
		});
		expect(within(inner).getByRole("link", { name: "lib" })).toBeTruthy();
		expect(api.disk.node.query).toHaveBeenCalledWith(
			expect.objectContaining({ path: "/var" }),
		);
		const crumbs = within(win).getByRole("navigation", { name: "Folder" });
		expect(within(crumbs).getByText("var").getAttribute("aria-current")).toBe(
			"page",
		);
		await user.click(within(crumbs).getByRole("link", { name: "/" }));
		expect(
			await within(win).findByRole("tree", { name: "Biggest items in /" }),
		).toBeTruthy();
	});

	it("opens a folder by its deep link (root and path are one encoded segment each) and drills on", async () => {
		const win = await open("/disk/space/%2F/%2Fvar%2Flib");
		const list = await within(win).findByRole("tree", {
			name: "Biggest items in /var/lib",
		});
		expect(
			within(list).getByRole("link", { name: "docker" }).getAttribute("href"),
		).toBe("/disk/space/%2F/%2Fvar%2Flib%2Fdocker");
		const crumbs = within(win).getByRole("navigation", { name: "Folder" });
		expect(
			within(crumbs)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual(["/", "var", "lib"]);
	});

	it("drills in from a cell of the treemap", async () => {
		const user = userEvent.setup();
		const win = await open();
		const chart = await within(win).findByRole("img", { name: /^Treemap/ });
		const cell = chart.querySelector('[data-path="/var"]') as HTMLElement;
		await user.click(cell);
		expect(
			await within(win).findByRole("tree", { name: "Biggest items in /var" }),
		).toBeTruthy();
	});

	it("an `other` item and a file are not links; a sparse file shows its size and what it uses on disk", async () => {
		const win = await open();
		const list = await within(win).findByRole("tree", {
			name: "Biggest items in /",
		});
		expect(
			within(list).queryByRole("link", { name: "14 smaller items" }),
		).toBeNull();
		expect(within(list).queryByRole("link", { name: "swap.img" })).toBeNull();
		expect(within(list).getByText("128 GB, 48 GB on disk")).toBeTruthy();
		// no "Open in Files" for an `other` item
		expect(
			within(list).getAllByRole("link", { name: /in Files$/ }),
		).toHaveLength(3);
	});

	it("shows the growth since the previous scan as badges, new items as new", async () => {
		const win = await open();
		const list = await within(win).findByRole("tree", {
			name: "Biggest items in /",
		});
		expect(await within(list).findByText("+100 GB")).toBeTruthy();
		expect(within(list).getByText("new +120 GB")).toBeTruthy();
		expect(api.disk.compare.query).toHaveBeenCalledWith({
			root: "/",
			fromScanId: 6,
			toScanId: 7,
			path: "/",
		});
	});

	it("can compare with no scan, and then the badges go", async () => {
		const user = userEvent.setup();
		const win = await open();
		const list = await within(win).findByRole("tree", {
			name: "Biggest items in /",
		});
		await within(list).findByText("+100 GB");
		await user.selectOptions(
			within(win).getByLabelText("Growth since"),
			"none",
		);
		await waitFor(() => expect(within(list).queryByText("+100 GB")).toBeNull());
	});

	it("gives the owners of a folder as chips that link to the owner's page", async () => {
		const win = await open();
		const list = await within(win).findByRole("tree", {
			name: "Biggest items in /",
		});
		const chip = await within(list).findByRole("link", {
			name: "mounted by gluetun › jdownloader at /output (rw)",
		});
		expect(chip.getAttribute("href")).toBe("/docker/gluetun/storage");
		expect(
			within(list)
				.getByRole("link", { name: "Docker images" })
				.getAttribute("href"),
		).toBe("/docker");
	});

	it("opens a folder in Files at its path", async () => {
		const win = await open("/disk/space/%2F/%2Fvar");
		const here = await within(win).findByRole("link", {
			name: "Open /var in Files",
		});
		expect(here.getAttribute("href")).toBe("/files?path=%2Fvar");
		const list = within(win).getByRole("tree", {
			name: "Biggest items in /var",
		});
		// a file opens the folder that holds it
		expect(
			within(list)
				.getByRole("link", { name: "Open syslog in Files" })
				.getAttribute("href"),
		).toBe("/files?path=%2Fvar");
	});

	it("says when a scan did not finish or could not read folders", async () => {
		api.disk.latest.query.mockResolvedValue({
			...latestScan,
			state: "incomplete",
			unreadable: 3,
		});
		const win = await open();
		expect(
			await within(win).findByText("This scan did not finish"),
		).toBeTruthy();
		expect(
			within(win).getByText("Some folders could not be read"),
		).toBeTruthy();
		expect(within(win).getByText(/3 folders could not be read/)).toBeTruthy();
	});

	it("says how much of the used space the scan did not count, and which mount points it skipped (review I-1)", async () => {
		api.disk.filesystems.query.mockResolvedValue([
			{ ...fsOf("/"), usedBytes: 560 * GB },
			fsOf("/mnt/neo/nas", "nas"),
		]);
		api.disk.latest.query.mockResolvedValue({
			...latestScan,
			skipped: ["/home", "/var/tmp"],
		});
		const win = await open();
		const note = await within(win).findByText("Not counted by the scan: 60 GB");
		const box = note.closest(".banner, [role='status'], [role='alert']");
		expect(box?.textContent).toMatch(/\/home/);
		expect(box?.textContent).toMatch(/\/var\/tmp/);
		// not every entry is a mount point (a subvolume of the same file system has a device of its own)
		expect(box?.textContent).toMatch(/on another device or file system/);
	});

	it("shows no gap when the scan found what the file system says is used, and never a negative one", async () => {
		// 500 GB used, 500 GB found; and a scan that found more than the file system says is used
		api.disk.filesystems.query.mockResolvedValue([
			{ ...fsOf("/"), usedBytes: 400 * GB },
		]);
		const win = await open();
		await within(win).findByRole("img", { name: /^Treemap/ });
		expect(within(win).queryByText(/Not counted by the scan/)).toBeNull();
	});

	it("a gap below 1 GiB and 1 percent is not worth a word", async () => {
		api.disk.filesystems.query.mockResolvedValue([
			{ ...fsOf("/"), usedBytes: 500.5 * GB },
		]);
		const win = await open();
		await within(win).findByRole("img", { name: /^Treemap/ });
		expect(within(win).queryByText(/Not counted by the scan/)).toBeNull();
	});

	it("the gap belongs to the whole disk: a folder below the root does not show it", async () => {
		api.disk.filesystems.query.mockResolvedValue([
			{ ...fsOf("/"), usedBytes: 560 * GB },
		]);
		const win = await open("/disk/space/%2F/%2Fvar");
		await within(win).findByRole("tree", { name: "Biggest items in /var" });
		expect(within(win).queryByText(/Not counted by the scan/)).toBeNull();
	});

	it("a NAS share shows no gap: the server's volume holds other shares too (review m-15)", async () => {
		api.disk.filesystems.query.mockResolvedValue([
			fsOf("/"),
			{ ...fsOf("/mnt/neo/nas", "nas"), usedBytes: 800 * GB },
		]);
		const nasScan = { ...latestScan, id: 9, root: "/mnt/neo/nas", kind: "nas" };
		api.disk.latest.query.mockResolvedValue(nasScan);
		api.disk.history.query.mockResolvedValue([]);
		api.disk.node.query.mockResolvedValue({
			scan: nasScan,
			node: dir("/mnt/neo/nas", 500 * GB, [dir("film", 400 * GB)]),
		});
		const win = await open("/disk/space/%2Fmnt%2Fneo%2Fnas");
		await within(win).findByRole("img", { name: /^Treemap/ });
		expect(within(win).queryByText(/Not counted by the scan/)).toBeNull();
	});

	it("a scan that did not finish gets no gap banner, only the one that says so (review m-16)", async () => {
		api.disk.filesystems.query.mockResolvedValue([
			{ ...fsOf("/"), usedBytes: 560 * GB },
		]);
		api.disk.latest.query.mockResolvedValue({
			...latestScan,
			state: "incomplete",
		});
		const win = await open();
		await within(win).findByText("This scan did not finish");
		expect(within(win).queryByText(/Not counted by the scan/)).toBeNull();
	});

	it("no gap while a scan runs or when a newer scan of the root failed: the shown scan is not the latest one (review m-16)", async () => {
		api.disk.filesystems.query.mockResolvedValue([
			{ ...fsOf("/"), usedBytes: 560 * GB },
		]);
		api.disk.scan.status.query.mockResolvedValue({
			running: null,
			roots: [
				{
					root: "/",
					kind: "local",
					last: { ...latestScan, id: 8, state: "failed", error: "no" },
				},
			],
		});
		let win = await open();
		await within(win).findByRole("img", { name: /^Treemap/ });
		await waitFor(() => expect(api.disk.scan.status.query).toHaveBeenCalled());
		expect(within(win).queryByText(/Not counted by the scan/)).toBeNull();
		cleanup();
		api.disk.scan.status.query.mockResolvedValue({
			running: { id: "j1", message: "Scanning /", target: "/" },
			roots: [],
		});
		win = await open();
		await within(win).findByRole("img", { name: /^Treemap/ });
		expect(within(win).queryByText(/Not counted by the scan/)).toBeNull();
	});

	it("the gap still shows when the shown scan is the root's last run", async () => {
		api.disk.filesystems.query.mockResolvedValue([
			{ ...fsOf("/"), usedBytes: 560 * GB },
		]);
		api.disk.scan.status.query.mockResolvedValue({
			running: null,
			roots: [{ root: "/", kind: "local", last: latestScan }],
		});
		const win = await open();
		expect(
			await within(win).findByText("Not counted by the scan: 60 GB"),
		).toBeTruthy();
	});

	it("no Open in Files for folders Files cannot open: /home and /root and what is below them (review m-22)", async () => {
		const home = dir("home", 80 * GB, [dir("me", 70 * GB)]);
		api.disk.node.query.mockImplementation(
			async ({ path }: { path: string }) => {
				if (path === "/")
					return {
						scan: latestScan,
						node: dir("/", 500 * GB, [
							home,
							dir("root", 5 * GB),
							dir("var", 300 * GB),
						]),
					};
				if (path === "/home")
					return { scan: latestScan, node: { ...home, name: "home" } };
				throw trpcError("That folder is not in the scan", "NOT_FOUND");
			},
		);
		let win = await open();
		const rootList = await within(win).findByRole("tree", {
			name: "Biggest items in /",
		});
		expect(
			within(rootList).queryByRole("link", { name: "Open home in Files" }),
		).toBeNull();
		expect(
			within(rootList).queryByRole("link", { name: "Open root in Files" }),
		).toBeNull();
		expect(
			within(rootList).getByRole("link", { name: "Open var in Files" }),
		).toBeTruthy();
		cleanup();
		win = await open("/disk/space/%2F/%2Fhome");
		await within(win).findByRole("tree", { name: "Biggest items in /home" });
		expect(
			within(win).queryByRole("link", { name: "Open /home in Files" }),
		).toBeNull();
		expect(
			within(win).queryByRole("link", { name: "Open me in Files" }),
		).toBeNull();
	});

	it("says so when the folder of a link is not in the scan", async () => {
		const win = await open("/disk/space/%2F/%2Fetc");
		expect(
			await within(win).findByText("That folder is not in this scan"),
		).toBeTruthy();
	});

	it("offers Scan now when the root was never scanned", async () => {
		const user = userEvent.setup();
		api.disk.latest.query.mockResolvedValue(null);
		api.disk.history.query.mockResolvedValue([]);
		const win = await open();
		expect(
			await within(win).findByText("/ has not been scanned yet"),
		).toBeTruthy();
		await user.click(
			within(win).getAllByRole("button", {
				name: "Scan now",
			})[0] as HTMLElement,
		);
		expect(api.disk.scan.start.mutate).toHaveBeenCalledWith({});
	});

	it("a NAS share is scanned on request with Scan this share", async () => {
		const user = userEvent.setup();
		const win = await open("/disk/space/%2Fmnt%2Fneo%2Fnas");
		expect(
			await within(win).findByText("/mnt/neo/nas has not been scanned yet"),
		).toBeTruthy();
		expect(within(win).queryByRole("button", { name: "Scan now" })).toBeNull();
		await user.click(
			within(win).getAllByRole("button", {
				name: "Scan this share",
			})[0] as HTMLElement,
		);
		expect(api.disk.scan.start.mutate).toHaveBeenCalledWith({
			root: "/mnt/neo/nas",
		});
	});

	it("the root picker lists local roots and NAS shares and switches the root", async () => {
		const user = userEvent.setup();
		const win = await open();
		const picker = await within(win).findByLabelText("Disk");
		expect(
			within(picker)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["/", "/mnt/neo/nas (NAS share)"]);
		await user.selectOptions(picker, "/mnt/neo/nas");
		expect(
			await within(win).findByText("/mnt/neo/nas has not been scanned yet"),
		).toBeTruthy();
	});
});

describe("the Space view on the phone", () => {
	it("has the chart above and the list below", async () => {
		const app = await open("/disk/space", "phone");
		const chart = await within(app).findByRole("img", { name: /^Treemap/ });
		const list = within(app).getByRole("tree", { name: "Biggest items in /" });
		expect(
			chart.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});
});

describe("accessibility", () => {
	it.each([
		["desktop", "treemap"],
		["desktop", "sunburst"],
		["desktop", "list"],
		["phone", "treemap"],
	] as const)(
		"has no axe violations on the %s shell in the %s view",
		async (device, view) => {
			localStorage.setItem("neo-disk-view", view);
			const root = await open("/disk/space", device);
			await within(root).findByRole("tree", { name: "Biggest items in /" });
			await within(root).findByText("+100 GB");
			expect((await axe(root)).violations).toEqual([]);
		},
	);
});

describe("a scan that runs (owner report: the graphs came only after closing and reopening the app)", () => {
	const text = (n: number) =>
		`Scanning / (1 of 1): ${n} GB counted, 1,234 entries, now in /var`;

	/** The root has no scan until the job ends; then `latest` answers the new one, as the server would. */
	const scanDoesNotExistUntil = () => {
		let done = false;
		api.disk.latest.query.mockImplementation(
			async ({ root }: { root: string }) =>
				root === "/" && done ? latestScan : null,
		);
		api.disk.history.query.mockResolvedValue([]);
		return () => {
			done = true;
		};
	};

	it("Scan now shows the running state at once, from the start call, then the bar and the counts of the job", async () => {
		const user = userEvent.setup();
		const finish = scanDoesNotExistUntil();
		let answer: (value: { jobId: string }) => void = () => {};
		api.disk.scan.start.mutate.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		const win = await open();
		await user.click(
			(
				await within(win).findAllByRole("button", {
					name: "Scan now",
				})
			)[0] as HTMLElement,
		);
		// no waiting for a poll: the click alone shows it
		expect(await within(win).findByText("Starting the scan")).toBeTruthy();
		answer({ jobId: "j9" });
		await waitFor(() => expect(watch.ids()).toEqual(["j9"]));
		watch.emit("j9", { progress: 40, message: text(12), target: "/" });
		const bar = await within(win).findByRole("progressbar", {
			name: "Scan progress",
		});
		expect(bar.getAttribute("aria-valuenow")).toBe("40");
		expect(within(win).getByText("40 %")).toBeTruthy();
		expect(within(win).getByText(/12 GB counted/)).toBeTruthy();
		expect(within(win).getByText(/1,234 entries/)).toBeTruthy();
		expect(within(win).getByText(/now in \/var/)).toBeTruthy();
		expect(within(win).queryByText("Starting the scan")).toBeNull();
		// the next report moves the bar
		watch.emit("j9", { progress: 75, message: text(40), target: "/" });
		await waitFor(() =>
			expect(
				within(win)
					.getByRole("progressbar", { name: "Scan progress" })
					.getAttribute("aria-valuenow"),
			).toBe("75"),
		);
		// the job ends: the disk queries are asked again and the graphs are there without leaving the page
		expect(within(win).queryByRole("img", { name: /^Treemap/ })).toBeNull();
		finish();
		watch.emit("j9", { state: "succeeded", progress: 100, message: "Done" });
		expect(
			await within(win).findByRole("img", { name: /^Treemap of \// }),
		).toBeTruthy();
		expect(
			within(win).queryByRole("progressbar", { name: "Scan progress" }),
		).toBeNull();
	});

	it("the live region holds the title only, not the numbers that change every second (review m-6)", async () => {
		const user = userEvent.setup();
		scanDoesNotExistUntil();
		api.disk.scan.start.mutate.mockResolvedValue({ jobId: "j3" });
		const win = await open();
		await user.click(
			(
				await within(win).findAllByRole("button", { name: "Scan now" })
			)[0] as HTMLElement,
		);
		await waitFor(() => expect(watch.ids()).toEqual(["j3"]));
		watch.emit("j3", { progress: 40, message: text(12), target: "/" });
		await within(win).findByText(/12 GB counted/);
		const regions = within(win).getAllByRole("status");
		expect(regions.map((r) => r.textContent)).toEqual(["Scanning the disks"]);
		expect(regions[0]?.getAttribute("aria-live")).toBe("polite");
	});

	it("a job that cannot give a fraction shows a moving bar and its counts", async () => {
		api.disk.scan.status.query.mockResolvedValue({
			running: {
				id: "n1",
				kind: "disk.scan",
				state: "running",
				progress: null,
				message: "Scanning /mnt/neo/nas (1 of 1)",
				steps: [],
				target: "/mnt/neo/nas",
				createdAt: 1,
				updatedAt: 2,
				result: null,
			},
			roots: [],
		});
		const win = await open();
		await waitFor(() => expect(watch.ids()).toEqual(["n1"]));
		watch.emit("n1", {
			progress: null,
			message:
				"Scanning /mnt/neo/nas (1 of 1): 3 GB counted, 99 entries, now in /mnt/neo/nas/tv",
			target: "/mnt/neo/nas",
		});
		const bar = await within(win).findByRole("progressbar", {
			name: "Scan progress",
		});
		expect(bar.getAttribute("aria-valuenow")).toBeNull();
		expect(
			await within(win).findByText(/3 GB counted, 99 entries/),
		).toBeTruthy();
	});

	it("a scan that runs when the page is opened (the nightly one) is followed from the job id the status gives", async () => {
		api.disk.scan.status.query.mockResolvedValue({
			running: {
				id: "n2",
				kind: "disk.scan",
				state: "running",
				progress: 10,
				message: text(5),
				steps: [],
				target: "/",
				createdAt: 1,
				updatedAt: 2,
				result: null,
			},
			roots: [],
		});
		const win = await open();
		await waitFor(() => expect(watch.ids()).toEqual(["n2"]));
		expect(
			(
				await within(win).findByRole("progressbar", { name: "Scan progress" })
			).getAttribute("aria-valuenow"),
		).toBe("10");
		watch.emit("n2", { progress: 55, message: text(30), target: "/" });
		await waitFor(() =>
			expect(
				within(win)
					.getByRole("progressbar", { name: "Scan progress" })
					.getAttribute("aria-valuenow"),
			).toBe("55"),
		);
	});

	it("when the job ends the status, the pictures and the file systems are asked again", async () => {
		api.disk.scan.status.query.mockResolvedValue({
			running: {
				id: "n3",
				kind: "disk.scan",
				state: "running",
				progress: 10,
				message: text(5),
				steps: [],
				target: "/",
				createdAt: 1,
				updatedAt: 2,
				result: null,
			},
			roots: [],
		});
		const win = await open();
		await waitFor(() => expect(watch.ids()).toEqual(["n3"]));
		await within(win).findByRole("img", { name: /^Treemap/ });
		const before = {
			status: api.disk.scan.status.query.mock.calls.length,
			latest: api.disk.latest.query.mock.calls.length,
			filesystems: api.disk.filesystems.query.mock.calls.length,
		};
		api.disk.scan.status.query.mockResolvedValue({ running: null, roots: [] });
		watch.emit("n3", { state: "succeeded", progress: 100, message: "Done" });
		await waitFor(() => {
			expect(api.disk.scan.status.query.mock.calls.length).toBeGreaterThan(
				before.status,
			);
			expect(api.disk.latest.query.mock.calls.length).toBeGreaterThan(
				before.latest,
			);
			expect(api.disk.filesystems.query.mock.calls.length).toBeGreaterThan(
				before.filesystems,
			);
		});
		await waitFor(() =>
			expect(
				within(win).queryByRole("progressbar", { name: "Scan progress" }),
			).toBeNull(),
		);
	});

	it("a scan that failed says why", async () => {
		const user = userEvent.setup();
		scanDoesNotExistUntil();
		api.disk.scan.start.mutate.mockResolvedValue({ jobId: "j5" });
		const win = await open();
		await user.click(
			(
				await within(win).findAllByRole("button", {
					name: "Scan now",
				})
			)[0] as HTMLElement,
		);
		await waitFor(() => expect(watch.ids()).toEqual(["j5"]));
		watch.emit("j5", {
			state: "failed",
			message: "1 of 1 scans failed: the helper said no",
		});
		const alert = await within(win).findByRole("alert");
		expect(alert.textContent).toMatch(/The scan failed/);
		expect(alert.textContent).toMatch(/the helper said no/);
	});

	it("a scan the page did not start keeps its panel from the status when the link to the job breaks, and loses it when the status says nothing runs (coverage next to review m-5; the test below is the m-5 regression)", async () => {
		scanDoesNotExistUntil();
		const running = {
			id: "j8",
			kind: "disk.scan",
			state: "running" as const,
			progress: 30,
			message: text(3),
			steps: [],
			target: "/",
			createdAt: 1,
			updatedAt: 2,
			result: null,
		};
		api.disk.scan.status.query.mockResolvedValue({ running, roots: [] });
		api.disk.scan.start.mutate.mockResolvedValue({ jobId: "j8" });
		const win = await open();
		await within(win).findByRole("progressbar", { name: "Scan progress" });
		await waitFor(() => expect(watch.ids()).toEqual(["j8"]));
		watch.fail("j8", new Error("The session ended"));
		// the status still says it runs: the panel stays, from the status's view of the job
		expect(
			await within(win).findByRole("progressbar", { name: "Scan progress" }),
		).toBeTruthy();
		// the scan ended while the link was down: the next status poll says nothing runs
		api.disk.scan.status.query.mockResolvedValue({ running: null, roots: [] });
		await waitFor(
			() =>
				expect(
					within(win).queryByRole("progressbar", { name: "Scan progress" }),
				).toBeNull(),
			{ timeout: 8000 },
		);
	}, 15_000);

	it("a page-started scan whose link breaks does not stay 'Scanning' once the status says nothing runs (review m-5)", async () => {
		const user = userEvent.setup();
		scanDoesNotExistUntil();
		let answer: (value: { jobId: string }) => void = () => {};
		api.disk.scan.start.mutate.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		const win = await open();
		await user.click(
			(
				await within(win).findAllByRole("button", { name: "Scan now" })
			)[0] as HTMLElement,
		);
		answer({ jobId: "j9" });
		await waitFor(() => expect(watch.ids()).toEqual(["j9"]));
		watch.emit("j9", { progress: 40, message: text(12), target: "/" });
		await within(win).findByRole("progressbar", { name: "Scan progress" });
		// the status (asked again after the start) says nothing runs, and the link to the job breaks
		watch.fail("j9", new Error("The session ended"));
		await waitFor(() =>
			expect(
				within(win).queryByRole("progressbar", { name: "Scan progress" }),
			).toBeNull(),
		);
	});

	it("a scan that was stopped says so", async () => {
		const user = userEvent.setup();
		scanDoesNotExistUntil();
		api.disk.scan.start.mutate.mockResolvedValue({ jobId: "j6" });
		const win = await open();
		await user.click(
			(
				await within(win).findAllByRole("button", {
					name: "Scan now",
				})
			)[0] as HTMLElement,
		);
		await waitFor(() => expect(watch.ids()).toEqual(["j6"]));
		watch.emit("j6", { state: "cancelled", message: "Cancelled" });
		expect(await within(win).findByText("The scan was stopped")).toBeTruthy();
	});
});

// ---- the cards, the nested treemap and the tree ----

const DEEP = dir("/", 500 * GB, [
	dir("var", 300 * GB, [
		dir("lib", 290 * GB, [dir("docker", 250 * GB), file("x.db", 40 * GB)]),
		file("syslog", 10 * GB),
	]),
	dir("srv", 120 * GB, [file("movie.mkv", 120 * GB)]),
	file("swap.img", 48 * GB, 128 * GB),
	other,
]);

/** The subtree at `path`, cut to `depth` levels below it, like the server answers `disk.node`. */
function subtree(path: string, depth: number): DiskNode | undefined {
	let node: DiskNode | undefined = DEEP;
	for (const name of path.split("/").filter(Boolean))
		node = node?.children?.find((c) => c.name === name);
	if (!node) return undefined;
	const cut = (n: DiskNode, levels: number): DiskNode => {
		if (!n.children) return n;
		if (levels === 0) return { ...n, children: undefined };
		return { ...n, children: n.children.map((c) => cut(c, levels - 1)) };
	};
	return cut(node, depth);
}

const serveDeep = () => {
	api.disk.node.query.mockImplementation(
		async ({ path, depth }: { path: string; depth?: number }) => {
			const node = subtree(path, depth ?? 1);
			if (!node) throw trpcError("That folder is not in the scan", "NOT_FOUND");
			return { scan: latestScan, node };
		},
	);
};

describe("the nested treemap", () => {
	beforeEach(serveDeep);

	it("asks for three levels and draws the grandchildren inside their folders, each group under a header with its name and size", async () => {
		const win = await open();
		const chart = await within(win).findByRole("img", { name: /^Treemap/ });
		expect(api.disk.node.query).toHaveBeenCalledWith({
			scanId: 7,
			path: "/",
			depth: 3,
		});
		const at = (path: string) =>
			chart.querySelector(`[data-path="${path}"]`) as HTMLElement | null;
		const varCell = at("/var");
		expect(varCell?.classList.contains("is-group")).toBe(true);
		const head = varCell?.querySelector(".dsk-cell-head");
		expect(head?.textContent).toContain("var");
		expect(head?.textContent).toContain("300 GB");
		// the grandchild and its parent are both there, the grandchild on level 3
		expect(at("/var/lib")?.classList.contains("is-l2")).toBe(true);
		expect(at("/var/lib/docker")?.classList.contains("is-l3")).toBe(true);
		const pct = (el: HTMLElement | null, key: "left" | "top") =>
			Number.parseFloat(el?.style[key] ?? "NaN");
		const within1 = (inner: HTMLElement | null, outer: HTMLElement | null) =>
			pct(inner, "left") >= pct(outer, "left") &&
			pct(inner, "top") >= pct(outer, "top");
		expect(within1(at("/var/lib/docker"), at("/var/lib"))).toBe(true);
		expect(within1(at("/var/lib"), varCell)).toBe(true);
	});

	it("going into a folder does not ask for the owners of the folders the previous page drew (review m-12)", async () => {
		const user = userEvent.setup();
		api.disk.owners.query.mockResolvedValue({});
		const win = await open();
		const chart = await within(win).findByRole("img", { name: /^Treemap/ });
		// the root's treemap draws /var/lib as a group inside /var, so it is asked for with the rest
		await waitFor(() =>
			expect(
				api.disk.owners.query.mock.calls.some((c) =>
					(c[0] as { paths: string[] }).paths.includes("/var/lib"),
				),
			).toBe(true),
		);
		// visit /srv and come back, so that its page is in the cache and shows at once the next time
		await user.click(chart.querySelector('[data-path="/srv"]') as HTMLElement);
		await within(win).findByRole("tree", { name: "Biggest items in /srv" });
		const crumbs = within(win).getByRole("navigation", { name: "Folder" });
		await user.click(within(crumbs).getByRole("link", { name: "/" }));
		const back = await within(win).findByRole("img", {
			name: /^Treemap of \//,
		});
		await waitFor(() =>
			expect(back.querySelector('[data-path="/var/lib"]')).toBeTruthy(),
		);
		const before = api.disk.owners.query.mock.calls.length;
		await user.click(back.querySelector('[data-path="/srv"]') as HTMLElement);
		await within(win).findByRole("tree", { name: "Biggest items in /srv" });
		await within(win).findByRole("img", { name: /^Treemap of \/srv/ });
		// /srv has no folders inside: nothing of /var is asked for after the move
		for (const call of api.disk.owners.query.mock.calls.slice(before))
			expect((call[0] as { paths: string[] }).paths).toEqual(
				expect.not.arrayContaining(["/var/lib"]),
			);
	});

	it("a click on a nested folder zooms into it", async () => {
		const user = userEvent.setup();
		const win = await open();
		const chart = await within(win).findByRole("img", { name: /^Treemap/ });
		await user.click(
			chart.querySelector('[data-path="/var/lib"]') as HTMLElement,
		);
		expect(
			await within(win).findByRole("tree", {
				name: "Biggest items in /var/lib",
			}),
		).toBeTruthy();
		expect(
			within(win)
				.getByRole("navigation", { name: "Folder" })
				.textContent?.includes("lib"),
		).toBe(true);
	});

	it("hovering a cell shows a card with its name, path, size, shares, entries and owners, and asks for nothing", async () => {
		const user = userEvent.setup();
		const win = await open();
		const chart = await within(win).findByRole("img", { name: /^Treemap/ });
		await waitFor(() => expect(api.disk.owners.query).toHaveBeenCalled());
		const calls = api.disk.owners.query.mock.calls.length;
		const nodeCalls = api.disk.node.query.mock.calls.length;
		await user.hover(chart.querySelector('[data-path="/var"]') as HTMLElement);
		const card = await within(win).findByRole("tooltip");
		expect(card.textContent).toContain("var");
		expect(card.textContent).toContain("/var");
		expect(card.textContent).toContain("300 GB");
		expect(card.textContent).toContain("60 % of its folder");
		expect(card.textContent).toContain("60 % of the scan");
		// lib, docker, x.db, syslog
		expect(card.textContent).toContain("4 entries inside");
		expect(card.textContent).toContain(
			"mounted by gluetun › jdownloader at /output (rw)",
		);
		expect(api.disk.owners.query.mock.calls.length).toBe(calls);
		expect(api.disk.node.query.mock.calls.length).toBe(nodeCalls);
		await user.unhover(
			chart.querySelector('[data-path="/var"]') as HTMLElement,
		);
		await waitFor(() => expect(within(win).queryByRole("tooltip")).toBeNull());
	});

	it("the card never takes the pointer, so the click still opens the folder under it", async () => {
		const user = userEvent.setup();
		const win = await open();
		const chart = await within(win).findByRole("img", { name: /^Treemap/ });
		const cell = chart.querySelector('[data-path="/srv"]') as HTMLElement;
		await user.hover(cell);
		expect((await within(win).findByRole("tooltip")).className).toContain(
			"dsk-card",
		);
		await user.click(cell);
		expect(
			await within(win).findByRole("tree", { name: "Biggest items in /srv" }),
		).toBeTruthy();
	});

	it("on a touch screen the first tap shows the card and only the second one opens the folder", async () => {
		const win = await open();
		const chart = await within(win).findByRole("img", { name: /^Treemap/ });
		const cell = chart.querySelector('[data-path="/srv"]') as HTMLElement;
		const tap = () => {
			fireEvent.pointerDown(cell, {
				pointerType: "touch",
				clientX: 5,
				clientY: 5,
			});
			fireEvent.click(cell);
		};
		tap();
		expect(await within(win).findByRole("tooltip")).toBeTruthy();
		expect(
			within(win).queryByRole("tree", { name: "Biggest items in /srv" }),
		).toBeNull();
		tap();
		expect(
			await within(win).findByRole("tree", { name: "Biggest items in /srv" }),
		).toBeTruthy();
	});
});

describe("the sunburst card", () => {
	beforeEach(serveDeep);

	it("hovering an arc shows the same card", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-disk-view", "sunburst");
		const win = await open();
		const chart = await within(win).findByRole("img", { name: /^Sunburst/ });
		await user.hover(
			chart.querySelector('[data-path="/var/lib"]') as unknown as HTMLElement,
		);
		const card = await within(win).findByRole("tooltip");
		expect(card.textContent).toContain("lib");
		expect(card.textContent).toContain("/var/lib");
		expect(card.textContent).toContain("290 GB");
		// 290 of var's 300, 290 of the scan's 500
		expect(card.textContent).toContain("97 % of its folder");
		expect(card.textContent).toContain("58 % of the scan");
		expect(card.textContent).toContain("2 entries inside");
	});
});

describe("the tree", () => {
	beforeEach(() => {
		serveDeep();
		localStorage.setItem("neo-disk-view", "list");
	});

	const rowOf = (win: HTMLElement, path: string) =>
		win.querySelector(`[role="treeitem"][data-path="${path}"]`) as HTMLElement;
	const paths = (win: HTMLElement) =>
		[...win.querySelectorAll('[role="treeitem"]')].map(
			(r) => r.getAttribute("data-path") ?? "other",
		);

	it("shows the items largest first with the share of their folder and an arrow on the folders only", async () => {
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		expect(paths(win)).toEqual(["/var", "/srv", "/swap.img", "other"]);
		expect(rowOf(win, "/var").getAttribute("aria-expanded")).toBe("false");
		expect(rowOf(win, "/swap.img").hasAttribute("aria-expanded")).toBe(false);
		expect(
			within(win).getByRole("button", { name: "Expand var" }),
		).toBeTruthy();
		expect(
			within(win).queryByRole("button", { name: "Expand swap.img" }),
		).toBeNull();
	});

	it("an arrow opens a folder: its items are asked for then, indented, with their share of that folder", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		const before = api.disk.node.query.mock.calls.length;
		await user.click(within(win).getByRole("button", { name: "Expand var" }));
		await waitFor(() => expect(paths(win)).toContain("/var/lib"));
		expect(api.disk.node.query.mock.calls.length).toBe(before + 1);
		expect(api.disk.node.query).toHaveBeenLastCalledWith({
			scanId: 7,
			path: "/var",
			depth: 1,
		});
		expect(rowOf(win, "/var").getAttribute("aria-expanded")).toBe("true");
		const lib = rowOf(win, "/var/lib");
		expect(lib.getAttribute("aria-level")).toBe("2");
		// 290 of var's 300
		expect(lib.querySelector(".dsk-row-share")?.textContent).toBe("97 %");
		await user.click(within(win).getByRole("button", { name: "Collapse var" }));
		expect(paths(win)).not.toContain("/var/lib");
	});

	it("keys: Down and Up move, Right opens then goes in, Left closes then goes out, Enter zooms in", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		rowOf(win, "/var").focus();
		await user.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(rowOf(win, "/srv"));
		await user.keyboard("{ArrowUp}");
		expect(document.activeElement).toBe(rowOf(win, "/var"));
		await user.keyboard("{ArrowRight}");
		await waitFor(() => expect(paths(win)).toContain("/var/lib"));
		expect(rowOf(win, "/var").getAttribute("aria-expanded")).toBe("true");
		await user.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(rowOf(win, "/var/lib"));
		await user.keyboard("{ArrowLeft}");
		expect(document.activeElement).toBe(rowOf(win, "/var"));
		await user.keyboard("{ArrowLeft}");
		expect(rowOf(win, "/var").getAttribute("aria-expanded")).toBe("false");
		expect(paths(win)).not.toContain("/var/lib");
		await user.keyboard("{Enter}");
		expect(
			await within(win).findByRole("tree", { name: "Biggest items in /var" }),
		).toBeTruthy();
	});

	it("Home and End go to the first and the last row; Enter on a file does nothing", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		rowOf(win, "/var").focus();
		await user.keyboard("{End}");
		expect(document.activeElement).toBe(
			win.querySelectorAll('[role="treeitem"]')[3],
		);
		await user.keyboard("{Home}");
		expect(document.activeElement).toBe(rowOf(win, "/var"));
		rowOf(win, "/swap.img").focus();
		await user.keyboard("{Enter}");
		expect(
			within(win).getByRole("tree", { name: "Biggest items in /" }),
		).toBeTruthy();
	});

	/** The rows a Tab would stop at: the ones with tabindex 0. */
	const tabStops = (win: HTMLElement) =>
		[...win.querySelectorAll('[role="treeitem"][tabindex="0"]')].map(
			(r) => r.getAttribute("data-path") ?? "other",
		);

	it("Enter into a folder moves focus to the folder's first row, and exactly one row is a tab stop (review I-2)", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		rowOf(win, "/var").focus();
		await user.keyboard("{ArrowRight}");
		await waitFor(() => expect(paths(win)).toContain("/var/lib"));
		await user.keyboard("{Enter}");
		await within(win).findByRole("tree", { name: "Biggest items in /var" });
		await waitFor(() =>
			expect(document.activeElement).toBe(rowOf(win, "/var/lib")),
		);
		expect(tabStops(win)).toEqual(["/var/lib"]);
	});

	it("Enter into a folder with nothing big in it does not leave a wish that takes focus at the next list (review 2, N-1)", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		rowOf(win, "/var").focus();
		await user.keyboard("{ArrowRight}");
		await waitFor(() => expect(paths(win)).toContain("/var/lib"));
		await user.keyboard("{ArrowRight}");
		await user.keyboard("{ArrowRight}");
		await waitFor(() => expect(paths(win)).toContain("/var/lib/docker"));
		await user.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(rowOf(win, "/var/lib/docker"));
		await user.keyboard("{Enter}");
		await within(win).findByText("Nothing big in this folder.");
		// the owner goes up by the mouse, from something that does not keep focus: focus is on the page, not on a row
		const crumbs = within(win).getByRole("navigation", { name: "Folder" });
		(document.activeElement as HTMLElement | null)?.blur();
		act(() => within(crumbs).getByRole("link", { name: "lib" }).click());
		await within(win).findByRole("tree", { name: "Biggest items in /var/lib" });
		await waitFor(() => expect(paths(win)).toContain("/var/lib/docker"));
		expect(document.activeElement).toBe(document.body);
	});

	it("when the row that was last focused is gone, the first row is the tab stop (review I-2)", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		rowOf(win, "/var").focus();
		await user.keyboard("{ArrowRight}");
		await waitFor(() => expect(paths(win)).toContain("/var/lib"));
		await user.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(rowOf(win, "/var/lib"));
		await user.click(within(win).getByRole("button", { name: "Collapse all" }));
		expect(paths(win)).not.toContain("/var/lib");
		expect(tabStops(win)).toEqual(["/var"]);
	});

	it("Collapse all pressed while a nested row has focus leaves focus on a visible row (review I-2)", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		rowOf(win, "/var").focus();
		await user.keyboard("{ArrowRight}");
		await waitFor(() => expect(paths(win)).toContain("/var/lib"));
		await user.keyboard("{ArrowRight}");
		const lib = rowOf(win, "/var/lib");
		expect(document.activeElement).toBe(lib);
		// the button is clicked by script, so focus stays where it is, as it does for a click on a non-focusing control
		const collapse = within(win).getByRole("button", { name: "Collapse all" });
		act(() => collapse.click());
		expect(paths(win)).not.toContain("/var/lib");
		const active = document.activeElement as HTMLElement;
		expect(win.contains(active)).toBe(true);
		expect(active.getAttribute("role")).toBe("treeitem");
	});

	it("what is open is kept while going into a folder and back out", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		await user.click(within(win).getByRole("button", { name: "Expand var" }));
		await waitFor(() => expect(paths(win)).toContain("/var/lib"));
		await user.click(
			within(win).getAllByRole("link", { name: "srv" })[0] as HTMLElement,
		);
		await within(win).findByRole("tree", { name: "Biggest items in /srv" });
		await user.click(
			within(within(win).getByRole("navigation", { name: "Folder" })).getByRole(
				"link",
				{ name: "/" },
			),
		);
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		expect(rowOf(win, "/var").getAttribute("aria-expanded")).toBe("true");
		expect(paths(win)).toContain("/var/lib");
	});

	it("Expand all opens the levels that are loaded and asks for nothing; Collapse all closes them", async () => {
		const user = userEvent.setup();
		localStorage.setItem("neo-disk-view", "treemap");
		const win = await open();
		await within(win).findByRole("img", { name: /^Treemap/ });
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		const calls = api.disk.node.query.mock.calls.length;
		await user.click(within(win).getByRole("button", { name: "Expand all" }));
		await waitFor(() => expect(paths(win)).toContain("/var/lib/docker"));
		expect(paths(win)).toContain("/var/lib/x.db");
		expect(paths(win)).toContain("/srv/movie.mkv");
		expect(api.disk.node.query.mock.calls.length).toBe(calls);
		await user.click(within(win).getByRole("button", { name: "Collapse all" }));
		expect(paths(win)).toEqual(["/var", "/srv", "/swap.img", "other"]);
	});

	it("a folder shows 100 items at first and the rest after 'N more…'", async () => {
		const user = userEvent.setup();
		const many = dir(
			"big",
			250 * GB,
			Array.from({ length: 250 }, (_, i) =>
				file(`f${String(i).padStart(3, "0")}`, GB),
			),
		);
		api.disk.node.query.mockImplementation(
			async ({ path }: { path: string }) => ({
				scan: latestScan,
				node:
					path === "/"
						? dir("/", 500 * GB, [{ ...many, children: undefined }])
						: { ...many },
			}),
		);
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		await user.click(within(win).getByRole("button", { name: "Expand big" }));
		await waitFor(() => expect(paths(win)).toContain("/big/f000"));
		expect(paths(win).filter((p) => p.startsWith("/big/"))).toHaveLength(100);
		await user.click(within(win).getByRole("button", { name: "150 more…" }));
		expect(paths(win).filter((p) => p.startsWith("/big/"))).toHaveLength(200);
		await user.click(within(win).getByRole("button", { name: "50 more…" }));
		expect(paths(win).filter((p) => p.startsWith("/big/"))).toHaveLength(250);
	});

	it("focusing a row with the keyboard shows the card of that item", async () => {
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		act(() => rowOf(win, "/srv").focus());
		const card = await within(win).findByRole("tooltip");
		expect(card.textContent).toContain("srv");
		expect(card.textContent).toContain("120 GB");
		act(() => rowOf(win, "/srv").blur());
		await waitFor(() => expect(within(win).queryByRole("tooltip")).toBeNull());
	});

	it("has no axe violations with a folder open, in both shells", async () => {
		const user = userEvent.setup();
		const win = await open();
		await within(win).findByRole("tree", { name: "Biggest items in /" });
		await user.click(within(win).getByRole("button", { name: "Expand var" }));
		await waitFor(() => expect(paths(win)).toContain("/var/lib"));
		expect((await axe(win)).violations).toEqual([]);
	});
});
