import type { BrowseEntry, ChangesView } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { item, NOW, point, strip, summary } from "../test-fixtures";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	jobs: { watch: { subscribe: vi.fn() } },
	machines: { get: { query: vi.fn() } },
	backups: {
		destination: { query: vi.fn() },
		servers: { list: { query: vi.fn() } },
		defaults: { get: { query: vi.fn() } },
		items: {
			defaults: { get: { query: vi.fn() } },
			list: { query: vi.fn() },
			get: { query: vi.fn() },
			summary: { query: vi.fn() },
			runs: { query: vi.fn() },
			points: { query: vi.fn() },
			config: { query: vi.fn() },
			browse: { query: vi.fn() },
			changes: { query: vi.fn() },
			downloadLink: { mutate: vi.fn() },
			restore: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const started = vi.hoisted(() => vi.fn());
vi.mock("@/features/files/useDownload", () => ({ startDownload: started }));

const FEATURES = ["home", "settings", "settings.backups", "machines"] as const;

const STACK = item({ id: "stack-s1", name: "immich", state: "protected" });
const NEO = item({ id: "neo", kind: "neo", name: "neo", group: "neo" });
const SERVER_ITEM = item({
	id: "srv-1",
	kind: "server-folders",
	name: "coolify",
	group: "server:s1",
});
const MACHINE = item({
	id: "vm-1",
	kind: "machine",
	name: "win11-desktop",
	group: "machines",
	strip: strip({}),
});

const entry = (
	path: string,
	type: BrowseEntry["type"] = "file",
	size = 10,
): BrowseEntry => ({
	name: path.split("/").at(-1) as string,
	path,
	type,
	size,
	mtime: NOW - 86_400_000,
});

const LISTINGS: Record<string, BrowseEntry[]> = {
	"/data": [entry("/data/pgdata", "dir"), entry("/data/_project", "dir")],
	"/data/pgdata": [
		entry("/data/pgdata/base", "dir"),
		entry("/data/pgdata/PG_VERSION", "file", 3),
	],
	"/data/pgdata/base": [entry("/data/pgdata/base/1", "file", 8192)],
	"/mirror": [entry("/mirror/data", "dir")],
	"/mirror/data": [
		entry("/mirror/data/coolify", "dir"),
		{ ...entry("/mirror/data/etc-link", "symlink", 0), target: "/etc/passwd" },
		entry("/mirror/data/a[1].txt", "file", 5),
	],
	"/neo-self": [
		entry("/neo-self/database", "dir"),
		entry("/neo-self/notes-files", "dir"),
	],
};

const CHANGES: ChangesView = {
	newestPointId: "newest11",
	isNewest: false,
	sinceNewest: {
		new: 2,
		modified: 1,
		removed: null,
		entries: [{ status: "new", path: "/data/pgdata/extra.txt" }],
		truncated: false,
	},
	betweenPoints: {
		new: 1,
		modified: 0,
		removed: 1,
		entries: [
			{ status: "new", path: "/data/pgdata/later.txt" },
			{ status: "removed", path: "/data/pgdata/gone.txt" },
		],
		truncated: false,
	},
	disks: null,
	notes: [],
};

function arrange(items = [STACK, NEO, MACHINE]) {
	api.backups.items.list.query.mockResolvedValue(items);
	api.backups.items.get.query.mockImplementation(
		async ({ id }: { id: string }) => items.find((i) => i.id === id),
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.useRealTimers();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.host.info.query.mockResolvedValue({ timeZone: "UTC" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.backups.items.summary.query.mockResolvedValue(summary());
	api.backups.items.runs.query.mockResolvedValue([]);
	api.backups.items.points.query.mockResolvedValue([
		point({ pointId: "abcd1234", snapshotId: "abcd1234" }),
		point({
			pointId: "older567",
			snapshotId: "older567",
			at: NOW - 40 * 3_600_000,
		}),
		point({ pointId: "folder-1", snapshotId: null, folder: "x/y" }),
	]);
	api.backups.items.config.query.mockResolvedValue({
		kind: "stack",
		stack: "immich",
		volumes: [{ name: "pgdata", enabled: true, nfs: false }],
		projectDir: true,
		stopDuringBackup: false,
		bindMounts: [],
	});
	api.backups.servers.list.query.mockResolvedValue({
		servers: [{ id: "s1" }],
		localRsync: true,
		keyAvailable: true,
	});
	api.backups.destination.query.mockResolvedValue({
		kind: "repository",
		mount: "nas",
	});
	api.backups.items.browse.query.mockImplementation(
		async ({ path }: { path: string }) => ({
			path,
			entries: LISTINGS[path] ?? [],
			truncated: false,
		}),
	);
	api.backups.items.changes.query.mockResolvedValue(CHANGES);
	arrange();
});

async function open(id = "stack-s1") {
	renderNative(`/backups/item/${id}/browse`, {
		device: "desktop",
		features: FEATURES,
	});
	const win = await screen.findByRole("region", { name: "Backups" });
	return await within(win).findByTestId("bk-browse");
}

describe("the Browse tab", () => {
	it("is a tab of stacks and neod, not of machines", async () => {
		renderNative("/backups/item/vm-1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const tabs = await within(win).findByRole("tablist", {
			name: "Item sections",
		});
		expect(
			within(tabs)
				.getAllByRole("tab")
				.map((t) => t.textContent?.replace(/\d+$/, "").trim()),
		).toEqual(["Backups", "What is included", "Schedule"]);
	});

	it("lists the top of a stack backup and walks into a folder with the crumbs", async () => {
		const user = userEvent.setup();
		const browse = await open();
		const files = await within(browse).findByTestId("bk-files");
		await within(files).findByText("pgdata");
		// the project folder has a name of its own
		expect(within(files).getByText("Project folder")).toBeTruthy();
		await user.click(within(files).getByRole("button", { name: /pgdata/ }));
		await within(files).findByText("PG_VERSION");
		const crumbs = within(browse).getByRole("navigation", { name: "Path" });
		expect(within(crumbs).getByText("pgdata")).toBeTruthy();
		await user.click(within(crumbs).getByRole("button", { name: "immich" }));
		await within(files).findByText("Project folder");
		// the newest browsable backup is asked for, not the folder backup without a snapshot
		expect(api.backups.items.browse.query).toHaveBeenCalledWith({
			id: "stack-s1",
			pointId: "abcd1234",
			path: "/data",
		});
		const picker = within(browse).getByTestId("bk-browse-point");
		expect(within(picker).getAllByRole("option")).toHaveLength(2);
	});

	it("stays on its backup when the list is read again, and takes no other when that one is gone", async () => {
		const user = userEvent.setup();
		const at = (pointId: string, hours: number) =>
			point({ pointId, snapshotId: pointId, at: NOW - hours * 3_600_000 });
		api.backups.items.points.query.mockResolvedValue([at("abcd1234", 9)]);
		const { queryClient } = renderNative("/backups/item/stack-s1/browse", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const browse = await within(win).findByTestId("bk-browse");
		await user.click(
			await within(browse).findByRole("checkbox", { name: "Select pgdata" }),
		);
		const picker = () =>
			within(win).getByTestId("bk-browse-point") as HTMLSelectElement;

		api.backups.items.points.query.mockResolvedValue([
			at("newer000", 1),
			at("abcd1234", 9),
		]);
		await queryClient.invalidateQueries();
		await waitFor(() =>
			expect(within(picker()).getAllByRole("option")).toHaveLength(2),
		);
		expect(picker().value).toBe("abcd1234");
		expect(within(win).getByTestId("bk-count").textContent).toContain(
			"1 item selected",
		);

		api.backups.items.points.query.mockResolvedValue([at("newer000", 1)]);
		await queryClient.invalidateQueries();
		expect(
			await within(win).findByText(
				"The backup you were looking at is not there any more",
			),
		).toBeTruthy();
		expect(within(win).queryByTestId("bk-files")).toBeNull();
		// chosen by the person: from its top, with nothing picked
		await user.selectOptions(picker(), "newer000");
		expect(picker().value).toBe("newer000");
		expect(within(win).getByTestId("bk-count").textContent).toBe(
			"Select files or folders",
		);
	});

	it("downloads one file from a one-time link", async () => {
		const user = userEvent.setup();
		api.backups.items.downloadLink.mutate.mockResolvedValue({
			url: "/api/backups/download/abc",
			expiresAt: NOW + 60_000,
		});
		const browse = await open();
		const files = await within(browse).findByTestId("bk-files");
		await user.click(
			await within(files).findByRole("button", { name: /pgdata/ }),
		);
		await within(files).findByText("PG_VERSION");
		await user.click(
			within(files).getByRole("checkbox", { name: "Select PG_VERSION" }),
		);
		expect(within(browse).getByTestId("bk-count").textContent).toBe(
			"1 item selected",
		);
		await user.click(within(browse).getByTestId("bk-download"));
		await waitFor(() =>
			expect(started).toHaveBeenCalledWith("/api/backups/download/abc"),
		);
		expect(api.backups.items.downloadLink.mutate).toHaveBeenCalledWith({
			id: "stack-s1",
			pointId: "abcd1234",
			paths: ["/data/pgdata/PG_VERSION"],
		});
	});

	it("a backup that holds database dumps shows them under their own name, to download", async () => {
		const user = userEvent.setup();
		api.backups.items.points.query.mockResolvedValue([
			point({ pointId: "abcd1234", snapshotId: "abcd1234", dumps: ["db"] }),
		]);
		LISTINGS["/dumps"] = [entry("/dumps/db.sql.gz", "file", 2048)];
		api.backups.items.downloadLink.mutate.mockResolvedValue({
			url: "/api/backups/download/dd",
			expiresAt: NOW + 60_000,
		});
		const browse = await open();
		const tree = within(browse).getByRole("complementary", { name: "Folders" });
		await user.click(
			await within(tree).findByRole("button", { name: "Database dumps" }),
		);
		const files = within(browse).getByTestId("bk-files");
		await within(files).findByText("db.sql.gz");
		const crumbs = within(browse).getByRole("navigation", { name: "Path" });
		expect(within(crumbs).getByText("Database dumps")).toBeTruthy();
		await user.click(
			within(files).getByRole("checkbox", { name: "Select db.sql.gz" }),
		);
		await user.click(within(browse).getByTestId("bk-download"));
		await waitFor(() =>
			expect(api.backups.items.downloadLink.mutate).toHaveBeenCalledWith({
				id: "stack-s1",
				pointId: "abcd1234",
				paths: ["/dumps/db.sql.gz"],
			}),
		);
		// a dump is not restored as files: that is the job of its own sheet
		expect(
			within(browse)
				.getByTestId("bk-restore-selection")
				.getAttribute("aria-disabled"),
		).toBe("true");
		delete LISTINGS["/dumps"];
	});

	it("without a dump in the backup there is no such folder", async () => {
		const browse = await open();
		await within(browse).findByTestId("bk-files");
		const tree = within(browse).getByRole("complementary", { name: "Folders" });
		expect(
			within(tree).queryByRole("button", { name: "Database dumps" }),
		).toBeNull();
	});

	it("says a zip is made for a folder or several items", async () => {
		const user = userEvent.setup();
		const browse = await open();
		const files = await within(browse).findByTestId("bk-files");
		await user.click(
			await within(files).findByRole("checkbox", { name: "Select pgdata" }),
		);
		expect(within(browse).getByTestId("bk-count").textContent).toContain(
			"downloads as a zip",
		);
	});

	it("offers neod's secrets for looking at, not for picking", async () => {
		const browse = await open("neo");
		const files = await within(browse).findByTestId("bk-files");
		await within(files).findByText("database");
		const secret = within(files).getByRole("checkbox", {
			name: "Select database",
		}) as HTMLInputElement;
		expect(secret.disabled).toBe(true);
		const fine = within(files).getByRole("checkbox", {
			name: "Select notes-files",
		}) as HTMLInputElement;
		expect(fine.disabled).toBe(false);
	});

	it("a server item has the tab too: its copy below /mirror, a link shown with where it pointed, never offered", async () => {
		const user = userEvent.setup();
		arrange([STACK, NEO, MACHINE, SERVER_ITEM]);
		api.backups.items.config.query.mockResolvedValue({
			kind: "server-folders",
			paths: ["/data"],
			excludes: [],
		});
		const browse = await open("srv-1");
		const files = await within(browse).findByTestId("bk-files");
		await user.click(
			await within(files).findByRole("button", { name: /data/ }),
		);
		await within(files).findByText("etc-link");
		expect(within(files).getByTestId("bk-link-target").textContent).toMatch(
			/→ \/etc\/passwd/,
		);
		const link = within(files).getByRole("checkbox", {
			name: "Select etc-link",
		}) as HTMLInputElement;
		expect(link.disabled).toBe(true);
		expect(api.backups.items.browse.query).toHaveBeenCalledWith({
			id: "srv-1",
			pointId: "abcd1234",
			path: "/mirror",
		});
	});

	it("the item of a removed server says why Restore is not offered before the sheet opens (RB3 m4)", async () => {
		arrange([STACK, NEO, MACHINE, SERVER_ITEM]);
		api.backups.servers.list.query.mockResolvedValue({
			servers: [],
			localRsync: true,
			keyAvailable: true,
		});
		api.backups.items.config.query.mockResolvedValue({
			kind: "server-folders",
			paths: ["/data"],
			excludes: [],
		});
		renderNative("/backups/item/srv-1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const restore = await within(win).findByRole("button", {
			name: /Restore/,
		});
		await waitFor(() =>
			expect(restore.getAttribute("aria-disabled")).toBe("true"),
		);
		expect(
			within(win).getAllByText(/cannot be restored to it/).length,
		).toBeGreaterThan(0);
	});

	it("a name with a wildcard character can be downloaded but not restored on its own", async () => {
		const user = userEvent.setup();
		arrange([STACK, NEO, MACHINE, SERVER_ITEM]);
		api.backups.items.config.query.mockResolvedValue({
			kind: "server-folders",
			paths: ["/data"],
			excludes: [],
		});
		const browse = await open("srv-1");
		const files = await within(browse).findByTestId("bk-files");
		await user.click(
			await within(files).findByRole("button", { name: /data/ }),
		);
		await user.click(
			await within(files).findByRole("checkbox", { name: "Select a[1].txt" }),
		);
		expect(
			(within(browse).getByTestId("bk-download") as HTMLButtonElement).disabled,
		).toBe(false);
		expect(
			within(browse)
				.getByTestId("bk-restore-selection")
				.getAttribute("aria-disabled"),
		).toBe("true");
		expect(
			within(browse).getAllByText(/cannot be restored on its own/).length,
		).toBeGreaterThan(0);
	});

	it("a removed server: the files can be downloaded, restoring is switched off and says why", async () => {
		const user = userEvent.setup();
		arrange([STACK, NEO, MACHINE, SERVER_ITEM]);
		api.backups.servers.list.query.mockResolvedValue({
			servers: [],
			localRsync: true,
			keyAvailable: true,
		});
		api.backups.items.config.query.mockResolvedValue({
			kind: "server-folders",
			paths: ["/data"],
			excludes: [],
		});
		const browse = await open("srv-1");
		const files = await within(browse).findByTestId("bk-files");
		await user.click(
			await within(files).findByRole("button", { name: /data/ }),
		);
		await user.click(
			await within(files).findByRole("checkbox", { name: "Select coolify" }),
		);
		expect(
			(within(browse).getByTestId("bk-download") as HTMLButtonElement).disabled,
		).toBe(false);
		expect(
			within(browse)
				.getByTestId("bk-restore-selection")
				.getAttribute("aria-disabled"),
		).toBe("true");
		await waitFor(() =>
			expect(
				within(browse).getAllByText(/This server was removed/).length,
			).toBeGreaterThan(0),
		);
	});

	it("restores the picked files: the sheet starts at Where and shows the Changes step", async () => {
		const user = userEvent.setup();
		const browse = await open();
		const files = await within(browse).findByTestId("bk-files");
		await user.click(
			await within(files).findByRole("button", { name: /pgdata/ }),
		);
		await user.click(
			await within(files).findByRole("checkbox", { name: "Select PG_VERSION" }),
		);
		await user.click(within(browse).getByTestId("bk-restore-selection"));
		const sheet = await screen.findByTestId("bk-restore");
		expect(
			within(sheet).getByRole("radio", { name: /As a copy/ }),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Next" }));
		const changes = await screen.findByTestId("bk-changes");
		await within(changes).findByTestId("bk-changes-between");
		expect(api.backups.items.changes.query).toHaveBeenCalledWith({
			id: "stack-s1",
			pointId: "abcd1234",
			paths: ["/data/pgdata/PG_VERSION"],
		});
		expect(
			within(changes).getByTestId("bk-changes-between-counts").textContent,
		).toBe("1 new, 0 changed, 1 removed");
		// a dry run does not see what was deleted: no count for it, and it says so
		expect(
			within(changes).getByTestId("bk-changes-since-counts").textContent,
		).toBe("2 new, 1 changed");
		expect(within(changes).getByText(/cannot see them/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(
			within(screen.getByTestId("bk-restore")).getByText("1 file or folder"),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Restore as a copy" }));
		await waitFor(() =>
			expect(api.backups.items.restore.mutate).toHaveBeenCalledWith({
				itemId: "stack-s1",
				pointId: "abcd1234",
				what: { kind: "paths", paths: ["/data/pgdata/PG_VERSION"] },
				where: "copy",
			}),
		);
	});
});
