import type { DiskScanInfo, Filesystem } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import {
	appsFor,
	BUILTIN_APPS,
	DEFAULT_PINS,
} from "@/features/desktop/builtin-apps";
import { createJobWatch } from "@/test/job-watch";
import { renderNative } from "@/test/render-native";
import { settingsStorageRedirects } from "./pages";

const api = vi.hoisted(() => ({
	jobs: { watch: { subscribe: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	host: { info: { query: vi.fn() } },
	machines: { storage: { get: { query: vi.fn() }, set: { mutate: vi.fn() } } },
	storage: { mounts: { list: { query: vi.fn() } } },
	disk: {
		filesystems: { query: vi.fn() },
		drives: { query: vi.fn() },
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
const FEATURES = [
	"home",
	"settings",
	"settings.storage",
	"machines",
	"docker",
	"terminal",
] as const;

const fs = (over: Partial<Filesystem> = {}): Filesystem => ({
	mount: "/",
	device: "",
	fsType: "ext4",
	kind: "local",
	sizeBytes: 1000 * GB,
	usedBytes: 500 * GB,
	freeBytes: 500 * GB,
	usedPercent: 50,
	...over,
});
const scan = (over: Partial<DiskScanInfo> = {}): DiskScanInfo => ({
	id: 7,
	root: "/",
	kind: "local",
	startedAt: Date.now() - 3 * 3_600_000,
	finishedAt: Date.now() - 3 * 3_600_000 + 60_000,
	state: "done",
	totalDisk: 500 * GB,
	totalSize: 520 * GB,
	files: 1200,
	dirs: 90,
	unreadable: 0,
	skipped: [],
	error: null,
	...over,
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
	api.machines.storage.get.query.mockResolvedValue({ reservePercent: 10 });
	api.disk.filesystems.query.mockResolvedValue([
		fs(),
		fs({
			mount: "/var/lib/libvirt",
			fsType: "xfs",
			usedPercent: 90,
			usedBytes: 900 * GB,
			freeBytes: 100 * GB,
		}),
		fs({
			mount: "/data",
			usedPercent: 97,
			usedBytes: 970 * GB,
			freeBytes: 30 * GB,
		}),
	]);
	api.disk.scan.status.query.mockResolvedValue({
		running: null,
		roots: [
			{ root: "/", kind: "local", last: scan() },
			{
				root: "/data",
				kind: "local",
				last: scan({
					id: 8,
					root: "/data",
					state: "failed",
					error: "helper is not running",
				}),
			},
		],
	});
	api.disk.scan.start.mutate.mockResolvedValue({ jobId: "j1" });
});

describe("the Disk app is registered", () => {
	it("is a single-window app on every host (no feature), launched at /disk, on the Dock by default", () => {
		expect(appsFor([]).map((a) => a.id)).toEqual(["disk", "drop"]);
		expect(appsFor(["settings"]).map((a) => a.id)).toContain("disk");
		expect(BUILTIN_APPS.find((a) => a.id === "disk")).toMatchObject({
			title: "Disk",
			icon: "hard-drive",
			single: true,
			launchHref: "/disk",
			launchKey: "disk",
		});
		expect(BUILTIN_APPS.find((a) => a.id === "disk")?.feature).toBeUndefined();
		expect(DEFAULT_PINS).toContain("disk");
	});
});

describe("the Disk app on the desktop", () => {
	it("is one window with the sections in its sidebar", async () => {
		renderNative("/disk", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		await waitFor(() =>
			expect(win.querySelector('[data-app-frame="disk"]')).not.toBeNull(),
		);
		for (const name of [
			"Overview",
			"Space",
			"NAS shares",
			"Drives",
			"Machine reserve",
		])
			expect(await within(win).findByRole("link", { name })).toBeTruthy();
	});

	it("leaves out the sections whose feature is off", async () => {
		renderNative("/disk", {
			device: "desktop",
			features: ["home", "settings", "settings.storage"],
		});
		const win = await screen.findByRole("region", { name: /^Disk/ });
		await within(win).findByRole("link", { name: "NAS shares" });
		expect(
			within(win).queryByRole("link", { name: "Machine reserve" }),
		).toBeNull();
	});

	it("opens on a host without the storage and machines features (owner decision: always on), with Overview and Space only", async () => {
		renderNative("/disk", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		await within(win).findByRole("link", { name: "Overview" });
		expect(within(win).getByRole("link", { name: "Space" })).toBeTruthy();
		expect(within(win).queryByRole("link", { name: "NAS shares" })).toBeNull();
		expect(
			within(win).queryByRole("link", { name: "Machine reserve" }),
		).toBeNull();
		expect(within(win).getByRole("link", { name: "Drives" })).toBeTruthy();
	});

	it("Overview: a bar per file system, green below 85 percent, amber above, red above 95, and the last scan of each", async () => {
		renderNative("/disk", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		const bars = await within(win).findAllByRole("progressbar");
		expect(bars.map((b) => b.className)).toEqual([
			expect.not.stringMatching(/is-(warn|bad)/),
			expect.stringContaining("is-warn"),
			expect.stringContaining("is-bad"),
		]);
		expect(within(win).getByText("/var/lib/libvirt")).toBeTruthy();
		expect(within(win).getByText(/Scanned 3 hours ago/)).toBeTruthy();
		expect(within(win).getByText("Not scanned yet")).toBeTruthy();
		expect(within(win).getByText("helper is not running")).toBeTruthy();
	});

	it("Scan now starts a scan of every local file system", async () => {
		const user = userEvent.setup();
		renderNative("/disk", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		await user.click(
			await within(win).findByRole("button", { name: "Scan now" }),
		);
		expect(api.disk.scan.start.mutate).toHaveBeenCalledWith({});
	});

	it("shows the running scan with its job and a Stop button instead of Scan now", async () => {
		const user = userEvent.setup();
		api.disk.scan.status.query.mockResolvedValue({
			running: {
				id: "j1",
				kind: "disk.scan",
				state: "running",
				progress: null,
				message: "Scanning /",
				steps: [],
				target: "/",
				createdAt: 1,
				updatedAt: 2,
				result: null,
			},
			roots: [],
		});
		api.disk.scan.stop.mutate.mockResolvedValue({ ok: true });
		renderNative("/disk", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		expect(await within(win).findByText(/Scanning \//)).toBeTruthy();
		expect(within(win).queryByRole("button", { name: "Scan now" })).toBeNull();
		await user.click(within(win).getByRole("button", { name: "Stop scan" }));
		expect(api.disk.scan.stop.mutate).toHaveBeenCalled();
	});

	it("Scan now on the Overview shows the job's bar at once and, when the job ends, asks for the file systems and scans again", async () => {
		const user = userEvent.setup();
		renderNative("/disk", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		await user.click(
			await within(win).findByRole("button", { name: "Scan now" }),
		);
		await waitFor(() => expect(watch.ids()).toEqual(["j1"]));
		watch.emit("j1", {
			progress: 30,
			message: "Scanning / (1 of 1): 150 GB counted, 5 entries, now in /var",
			target: "/",
		});
		const bar = await within(win).findByRole("progressbar", {
			name: "Scan progress",
		});
		expect(bar.getAttribute("aria-valuenow")).toBe("30");
		const before = {
			filesystems: api.disk.filesystems.query.mock.calls.length,
			status: api.disk.scan.status.query.mock.calls.length,
		};
		watch.emit("j1", { state: "succeeded", progress: 100, message: "Done" });
		await waitFor(() => {
			expect(api.disk.filesystems.query.mock.calls.length).toBeGreaterThan(
				before.filesystems,
			);
			expect(api.disk.scan.status.query.mock.calls.length).toBeGreaterThan(
				before.status,
			);
		});
		await waitFor(() =>
			expect(
				within(win).queryByRole("progressbar", { name: "Scan progress" }),
			).toBeNull(),
		);
	});

	it("shows an error when the scan cannot start", async () => {
		const user = userEvent.setup();
		api.disk.scan.start.mutate.mockRejectedValue(
			new Error("A scan is already running"),
		);
		renderNative("/disk", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		await user.click(
			await within(win).findByRole("button", { name: "Scan now" }),
		);
		expect(
			await within(win).findByText("A scan is already running"),
		).toBeTruthy();
	});

	it("/disk/mounts is the Drives page now (the old address redirects)", async () => {
		api.disk.drives.query.mockResolvedValue({ drives: [], at: 1 });
		renderNative("/disk/mounts", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		expect(await within(win).findByText("No drive found")).toBeTruthy();
	});

	it("NAS shares and VM reserve are the moved Storage sections", async () => {
		renderNative("/disk/nas", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		expect(await within(win).findByText("No NAS share yet")).toBeTruthy();
	});

	it("the VM reserve page holds the pool reserve", async () => {
		renderNative("/disk/reserve", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		expect(await within(win).findByDisplayValue("10")).toBeTruthy();
	});
});

describe("the old Settings > Storage addresses", () => {
	it.each([
		["/settings/storage", "No NAS share yet"],
		["/settings/storage?focus=nas", "No NAS share yet"],
		["/settings/storage/nas", "No NAS share yet"],
	])(
		"%s opens the Disk app's NAS shares, not a Settings window",
		async (href, text) => {
			renderNative(href, { device: "desktop", features: FEATURES });
			const win = await screen.findByRole("region", { name: /^Disk/ });
			expect(await within(win).findByText(text)).toBeTruthy();
			expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
		},
	);

	it("/settings/storage/vm-pool goes to the VM reserve", async () => {
		renderNative("/settings/storage/vm-pool", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: /^Disk/ });
		expect(await within(win).findByDisplayValue("10")).toBeTruthy();
	});

	it("keeps the query on the new address", async () => {
		api.disk.drives.query.mockResolvedValue({ drives: [], at: 1 });
		renderNative("/settings/storage/mounts?focus=alerts", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: /^Disk/ });
		await within(win).findByText("No drive found");
	});

	it("hands the query of the old address on to the new one", () => {
		const [plain, section] = settingsStorageRedirects;
		const element = plain?.render({
			params: {},
			search: { focus: "nas" },
		}) as ReactElement<{ to: string; search: unknown }>;
		expect(element.props.to).toBe("/disk/nas");
		expect(element.props.search).toEqual({ focus: "nas" });
		const mounts = section?.render({
			params: { section: "mounts" },
			search: { a: "1" },
		}) as ReactElement<{ to: string; search: unknown }>;
		expect(mounts.props.to).toBe("/disk/drives");
		expect(mounts.props.search).toEqual({ a: "1" });
		const unknown = section?.render({
			params: { section: "whatever" },
			search: {},
		}) as ReactElement<{ to: string }>;
		expect(unknown.props.to).toBe("/disk/nas");
	});

	it("Settings no longer lists Storage", async () => {
		renderNative("/settings", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Settings/ });
		await within(win).findByRole("link", { name: /^Sign-in security/ });
		expect(within(win).queryByRole("link", { name: /^Storage/ })).toBeNull();
	});
});

describe("the Disk app on the phone", () => {
	it("is a full-screen app with the sections as pills", async () => {
		renderNative("/disk", { device: "phone", features: FEATURES });
		const app = await screen.findByTestId("phone-shell");
		expect(app.querySelector('[data-app-frame="disk"]')).not.toBeNull();
		expect(
			await within(app).findByRole("button", { name: "Scan now" }),
		).toBeTruthy();
		expect(await within(app).findAllByRole("progressbar")).toHaveLength(3);
	});

	it("takes /settings/storage to the NAS shares", async () => {
		renderNative("/settings/storage", { device: "phone", features: FEATURES });
		const app = await screen.findByTestId("phone-shell");
		expect(await within(app).findByText("No NAS share yet")).toBeTruthy();
		expect(app.querySelector('[data-app-frame="disk"]')).not.toBeNull();
	});

	it("has no accessibility violations on the Overview", async () => {
		const { container } = renderNative("/disk", {
			device: "phone",
			features: FEATURES,
		});
		await screen.findAllByRole("progressbar");
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("the Disk app is on the phone library and the Dock", () => {
	it("lists Disk among the apps of a host with the storage feature", () => {
		expect(appsFor(FEATURES).some((a) => a.id === "disk")).toBe(true);
	});
});
