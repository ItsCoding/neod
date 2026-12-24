import {
	refusalMessage,
	VOLUME_IMAGE_MISSING,
	type VolumeFileEntry,
	type VolumePlace,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { formatDate } from "@/lib/format";
import { trpcError } from "@/test/errors";
import { renderNative } from "@/test/render-native";
import { createFakeFs, HOME } from "../test-fixtures";
import { VolumeCopy } from "./VolumeCopy";

/** Docker volumes in Files: listed by app, looked into and downloaded from, never changed. */

const host = createFakeFs();
const api = vi.hoisted(() => ({
	places: vi.fn(),
	volumes: vi.fn(),
	volumeList: vi.fn(),
	prepare: vi.fn(),
	openText: vi.fn(),
	copyOut: vi.fn(),
	stopCopy: vi.fn(),
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	save: vi.fn(),
	access: vi.fn(),
}));

vi.mock("@/features/access/useAccess", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/access/useAccess")>()),
	useAccess: () => api.access() ?? null,
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: async () => ({ timeZone: "UTC" }) } },
		totp: { status: { query: async () => ({ enabled: false }) } },
		terminal: {
			sessions: {
				list: { query: async () => [] },
				watch: { subscribe: () => ({ unsubscribe: vi.fn() }) },
			},
		},
		docker: {
			volumes: {
				places: { query: api.places },
				list: { query: api.volumes },
				files: {
					list: { query: api.volumeList },
					prepareDownload: { mutate: api.prepare },
					openText: { mutate: api.openText },
					copyOut: { mutate: api.copyOut },
					stopCopy: { mutate: api.stopCopy },
				},
			},
		},
		files: {
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
			read: { query: api.read },
			save: { mutate: api.save },
		},
	},
}));

const FEATURES = ["home", "docker", "terminal", "settings"] as const;
const RANDOM = "4f".repeat(32);
const RANDOM_UNUSED = "9c".repeat(32);

const place = (over: Partial<VolumePlace> & { name: string }): VolumePlace => ({
	label: over.name,
	unnamed: false,
	owner: null,
	usedBy: [],
	idle: false,
	database: false,
	folder: null,
	folderKind: null,
	closed: null,
	createdAt: null,
	...over,
});
const user = (container: string, target: string, database = false) => ({
	container,
	target,
	running: true,
	database,
});
const immich = { kind: "stack", name: "immich" } as const;
const jellyfin = { kind: "project", name: "jellyfin" } as const;

const PLACES: VolumePlace[] = [
	place({
		name: "immich_pgdata",
		owner: immich,
		database: true,
		usedBy: [user("immich_postgres", "/var/lib/postgresql/data", true)],
	}),
	place({
		name: "immich_model-cache",
		owner: immich,
		usedBy: [user("immich_ml", "/cache")],
	}),
	place({
		name: "jellyfin_media",
		owner: jellyfin,
		folder: "/mnt/neo/nas",
		folderKind: "nas",
		usedBy: [user("jellyfin", "/media")],
	}),
	place({
		name: "jellyfin_music",
		owner: jellyfin,
		folderKind: "nas",
		closed: "The NAS does not answer",
		idle: false,
	}),
	place({
		name: RANDOM,
		label: "syncthing · /var/syncthing/data",
		unnamed: true,
		owner: { kind: "container", name: "syncthing" },
		usedBy: [user("syncthing", "/var/syncthing/data")],
	}),
	place({
		name: "shelf_books",
		owner: { kind: "stack", name: "shelf" },
		idle: true,
	}),
	place({
		name: RANDOM_UNUSED,
		label: "Unnamed volume",
		unnamed: true,
		createdAt: 1_700_000_000_000,
	}),
];

const entry = (over: Partial<VolumeFileEntry>): VolumeFileEntry => ({
	name: "x",
	type: "file",
	size: 10,
	mtime: 1_700_000_000_000,
	secret: false,
	...over,
});
const listing = (path: string, entries: VolumeFileEntry[]) => ({
	volume: "v",
	path,
	truncated: false,
	unshown: 0,
	entries,
});
const TOP = [
	entry({ name: "zeta.conf", size: 1 }),
	entry({ name: "base", type: "dir" }),
	entry({ name: "PG_VERSION", size: 3000 }),
	entry({ name: "latest", type: "link" }),
];

let clicked: string[] = [];
beforeEach(() => {
	vi.clearAllMocks();
	host.seed();
	api.access.mockReturnValue(undefined);
	api.places.mockResolvedValue(PLACES);
	api.volumes.mockResolvedValue([
		{ name: "immich_pgdata", sizeBytes: 1_900_000_000 },
		{ name: "immich_model-cache", sizeBytes: 800_000_000 },
	]);
	api.volumeList.mockImplementation(async ({ path }: { path: string }) =>
		listing(path, path === "/" ? TOP : [entry({ name: "inner.bin" })]),
	);
	api.prepare.mockResolvedValue({
		ticket: "T".repeat(22),
		name: "PG_VERSION",
		size: 3,
		secret: false,
	});
	// a file without a kind of its own is asked about first: not text, so it is downloaded
	api.openText.mockResolvedValue({ kind: "binary", size: 3 });
	api.home.mockResolvedValue({
		...host.home(),
		places: [
			{
				id: "home",
				group: "favorites",
				kind: "yours",
				label: "Home",
				path: HOME,
				available: true,
				as: "login",
			},
			{
				id: "stacks",
				group: "apps",
				kind: "apps",
				label: "Stacks",
				path: "/srv/stacks",
				available: true,
				as: "neo",
			},
			{
				id: "host",
				group: "system",
				kind: "neod",
				label: "Host (/)",
				path: "/",
				available: true,
				as: "login",
			},
		],
		favorites: [],
	});
	api.list.mockImplementation((input: { path: string }) =>
		host.calls.list(input),
	);
	api.stat.mockImplementation((input: { path: string }) =>
		host.calls.stat(input),
	);
	api.read.mockResolvedValue({
		kind: "text",
		content: "line one\n",
		token: "1:8",
		size: 9,
		mtime: 1,
		mode: 0o644,
	});
	clicked = [];
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		clicked.push(this.getAttribute("href") ?? "");
	});
});
afterEach(() => vi.restoreAllMocks());

const open = async (
	href = "/files",
	device: "desktop" | "phone" = "desktop",
) => {
	// The desktop would bring back the window of an earlier render, and nothing chosen there is chosen here.
	localStorage.clear();
	localStorage.setItem("neo.files.groups.open", "{}");
	const view = renderNative(href, { device, features: FEATURES });
	const frame = await waitFor(() => {
		const el = document.querySelector<HTMLElement>('[data-app-frame="files"]');
		if (!el) throw new Error("no Files frame yet");
		return el;
	});
	return { ...view, frame, me: userEvent.setup() };
};

const groupHref = (id: string) => `/files?volumes=${encodeURIComponent(id)}`;
const volumeHref = (id: string, name: string, path?: string) =>
	`${groupHref(id)}&volume=${name}${path ? `&path=${encodeURIComponent(path)}` : ""}`;

const places = (frame: HTMLElement) =>
	within(frame).findByRole("navigation", { name: "Places" });
const volumesHead = (nav: HTMLElement) =>
	within(nav).findByRole("button", { name: "Volumes" });
const rowOf = async (frame: HTMLElement, name: string | RegExp) =>
	(await within(frame).findByText(name, { selector: ".fb-name" })).closest(
		"tr",
	) as HTMLElement;
const banner = (frame: HTMLElement, name: string) =>
	within(frame).findByRole("region", { name });
const names = (frame: HTMLElement) =>
	[...frame.querySelectorAll("tbody .fb-name")].map((el) => el.textContent);

describe("the Volumes group of the sidebar", () => {
	it("is folded, after Apps and before System, with the number of volumes, one row per app once opened", async () => {
		const { frame, me } = await open();
		const nav = await places(frame);
		const head = await volumesHead(nav);
		expect(head.getAttribute("aria-expanded")).toBe("false");
		const heads = within(nav)
			.getAllByRole("button", { expanded: false })
			.concat(within(nav).getAllByRole("button", { expanded: true }));
		expect(heads.length).toBeGreaterThan(2);
		const titles = [...nav.querySelectorAll(".fg-h .nv-title")].map(
			(el) => el.textContent,
		);
		expect(titles).toEqual(["Favorites", "Apps", "Volumes", "System"]);
		expect(head.parentElement?.textContent).toContain("7");
		await me.click(head);
		const section = head.closest(".nv-sec") as HTMLElement;
		const rows = [...section.querySelectorAll(".nv-i")].map(
			(el) => el.textContent,
		);
		expect(rows).toEqual([
			"immich2",
			"jellyfin2",
			"shelf1",
			"syncthing1",
			"Not used1",
		]);
		expect(section.textContent).not.toContain(RANDOM);
	});

	it("never holds the other places back, and a Docker that does not answer says so in its group only", async () => {
		api.places.mockRejectedValue(
			trpcError("Docker does not answer", "UNAVAILABLE"),
		);
		const { frame, me } = await open();
		const nav = await places(frame);
		await within(nav).findByRole("button", { name: /Home/ });
		await me.click(await volumesHead(nav));
		await within(nav).findByText("Docker does not answer");
		expect(within(nav).getByRole("button", { name: "System" })).toBeTruthy();
		api.places.mockResolvedValue(PLACES);
		await me.click(within(nav).getByRole("button", { name: "Try again" }));
		await within(nav).findByRole("button", { name: /immich/ });
	});

	it("is not there without volumes, nor where Docker is hidden", async () => {
		api.places.mockResolvedValue([]);
		const first = await open();
		let nav = await places(first.frame);
		await within(nav).findByRole("button", { name: /Home/ });
		await waitFor(() => expect(api.places).toHaveBeenCalled());
		expect(within(nav).queryByRole("button", { name: "Volumes" })).toBeNull();
		first.unmount();

		api.places.mockClear();
		api.access.mockReturnValue({
			network: "internet",
			levels: { files: "full", docker: "hidden" },
		});
		const second = await open();
		nav = await places(second.frame);
		await within(nav).findByRole("button", { name: /Home/ });
		expect(within(nav).queryByRole("button", { name: "Volumes" })).toBeNull();
		expect(api.places).not.toHaveBeenCalled();
	});
});

describe("a group", () => {
	it("lists its volumes with size and user, under its banner, with one row of the sidebar marked", async () => {
		const { frame, me } = await open();
		const nav = await places(frame);
		await me.click(await volumesHead(nav));
		await me.click(within(nav).getByRole("button", { name: /immich/ }));
		const head = await banner(frame, "Stack immich");
		expect(head.textContent).toContain("2 volumes");
		expect(
			within(head).getByRole("button", { name: "Open the stack" }),
		).toBeTruthy();
		const db = await rowOf(frame, "immich_pgdata");
		await waitFor(() => expect(db.textContent).toContain("1.9 GB"));
		expect(db.textContent).toContain("Database, running");
		expect(db.textContent).toContain(
			"immich_postgres · /var/lib/postgresql/data",
		);
		const after = await places(frame);
		const marked = after.querySelectorAll('[aria-current="true"]');
		expect([...marked].map((el) => el.textContent)).toEqual(["immich2"]);
		expect(api.volumeList).not.toHaveBeenCalled();
	});

	it("opens a NAS volume as its folder, and says why a closed one is not opened", async () => {
		const { frame, me } = await open(groupHref("project:jellyfin"));
		const closed = await rowOf(frame, "jellyfin_music");
		expect(closed.textContent).toContain("The NAS does not answer");
		expect(within(closed).getByText("On the NAS")).toBeTruthy();
		await me.click(closed);
		expect(await banner(frame, "Project jellyfin")).toBeTruthy();
		const nas = await rowOf(frame, "jellyfin_media");
		expect(nas.textContent).toContain("On the NAS");
		await me.click(within(nas).getByRole("button", { name: "jellyfin_media" }));
		await within(frame).findByRole("row", { name: "song.mp3" });
		expect(api.volumeList).not.toHaveBeenCalled();
	});

	it("says that unused volumes are only kept, and that a stopped stack's is not running", async () => {
		const unused = await open(groupHref("unused"));
		await banner(unused.frame, "No container uses these");
		await within(unused.frame).findByText(
			/Kept by Docker, used by no app\. Delete them in Docker › Volumes\./,
		);
		expect((await rowOf(unused.frame, "Unnamed volume")).textContent).toContain(
			formatDate(1_700_000_000_000, "UTC"),
		);
		expect(unused.frame.textContent).not.toContain(RANDOM_UNUSED);
		unused.unmount();

		const stopped = await open(groupHref("stack:shelf"));
		expect((await rowOf(stopped.frame, "shelf_books")).textContent).toContain(
			"Not running",
		);
	});
});

describe("inside a volume", () => {
	it("shows the folders first, goes into one and up again, and sorts", async () => {
		const { frame, me } = await open(groupHref("stack:immich"));
		await me.click(
			within(await rowOf(frame, "immich_pgdata")).getByRole("button", {
				name: "immich_pgdata",
			}),
		);
		const head = await banner(frame, "immich_pgdata");
		await waitFor(() =>
			expect(head.textContent).toContain(
				"Docker volume · 1.9 GB · used by immich_postgres",
			),
		);
		expect(head.textContent).toContain(
			"A database is writing here. Look, download and copy only.",
		);
		await rowOf(frame, "PG_VERSION");
		expect(names(frame)).toEqual(["base", "latest", "PG_VERSION", "zeta.conf"]);
		await me.click(within(frame).getByRole("button", { name: "Size" }));
		expect(names(frame)).toEqual(["base", "zeta.conf", "latest", "PG_VERSION"]);
		for (const action of ["New", "Upload", "Select", "Split"])
			expect(within(frame).queryByRole("button", { name: action })).toBeNull();

		await me.click(within(frame).getByRole("button", { name: "base" }));
		await rowOf(frame, "inner.bin");
		const crumbs = within(frame).getByRole("navigation", { name: "Path" });
		expect(
			within(crumbs)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["Volumes", "immich", "immich_pgdata", "base"]);
		await me.click(
			within(frame).getByRole("button", { name: "Parent folder" }),
		);
		await rowOf(frame, "PG_VERSION");
		await me.click(
			within(frame).getByRole("button", { name: "Parent folder" }),
		);
		await banner(frame, "Stack immich");
	});

	it("shows a link but does not open or download it", async () => {
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		const link = await rowOf(frame, "latest");
		expect(link.textContent).toContain("Link, not followed");
		await me.click(link);
		expect(within(link).queryByRole("button")).toBeNull();
		expect(api.prepare).not.toHaveBeenCalled();
		expect(api.volumeList).toHaveBeenCalledTimes(1);
	});

	it("downloads a file at a click, and asks first where a database is writing", async () => {
		const plain = await open(volumeHref("stack:immich", "immich_model-cache"));
		await plain.me.click(await rowOf(plain.frame, "PG_VERSION"));
		await waitFor(() => expect(clicked).toHaveLength(1));
		expect(clicked[0]).toBe(`/api/docker/volume-file?ticket=${"T".repeat(22)}`);
		expect(screen.queryByRole("dialog", { name: /Download/ })).toBeNull();
		plain.unmount();

		clicked = [];
		api.prepare.mockClear();
		const db = await open(volumeHref("stack:immich", "immich_pgdata"));
		await db.me.click(
			within(await rowOf(db.frame, "PG_VERSION")).getByRole("button", {
				name: "Actions for PG_VERSION",
			}),
		);
		await db.me.click(
			await screen.findByRole("menuitem", { name: "Download" }),
		);
		const question = await screen.findByRole("dialog", {
			name: "Download “PG_VERSION”?",
		});
		expect(question.textContent).toContain(
			"immich_postgres is running and writing to these files. A file copied now may be broken or out of date. To save a database, use the stack's backup.",
		);
		expect(api.prepare).not.toHaveBeenCalled();
		await db.me.click(
			within(question).getByRole("button", { name: "Download anyway" }),
		);
		await waitFor(() => expect(clicked).toHaveLength(1));
		expect(api.prepare).toHaveBeenCalledWith({
			volume: "immich_pgdata",
			path: "/PG_VERSION",
		});
	});

	it("at view level shows the names and offers no download", async () => {
		api.access.mockReturnValue({
			network: "tailscale",
			levels: { files: "full", docker: "view" },
		});
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		const head = await banner(frame, "immich_model-cache");
		expect(head.textContent).toContain(
			"From Tailscale you can see the names here, not open or download files.",
		);
		const file = await rowOf(frame, "PG_VERSION");
		await me.click(file);
		expect(within(file).queryByRole("button")).toBeNull();
		expect(api.prepare).not.toHaveBeenCalled();
	});

	it("never names an unnamed volume by its random name", async () => {
		const { frame } = await open(volumeHref("container:syncthing", RANDOM));
		await banner(frame, "syncthing · /var/syncthing/data");
		await rowOf(frame, "PG_VERSION");
		expect(document.body.textContent).not.toContain(RANDOM);
		expect(document.body.innerHTML.match(/title="[^"]*4f4f4f/)).toBeNull();
	});

	it("opens a volume that is a folder as that folder, without starting a reader", async () => {
		const { frame } = await open(
			volumeHref("project:jellyfin", "jellyfin_media"),
		);
		await within(frame).findByRole("row", { name: "song.mp3" });
		expect(api.volumeList).not.toHaveBeenCalled();
	});

	it("says why a closed volume is not opened, without starting a reader", async () => {
		const { frame } = await open(
			volumeHref("project:jellyfin", "jellyfin_music"),
		);
		await within(frame).findByText("This volume cannot be opened from Files");
		expect(frame.textContent).toContain("The NAS does not answer");
		expect(api.volumeList).not.toHaveBeenCalled();
	});

	it("says it is gone once the volume is deleted, with the way back", async () => {
		api.volumeList.mockRejectedValue(trpcError("No such volume", "NOT_FOUND"));
		api.places
			.mockResolvedValueOnce(PLACES)
			.mockResolvedValue(PLACES.filter((p) => p.name !== "immich_model-cache"));
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		await within(frame).findByText("This volume is gone");
		await me.click(
			within(frame).getByRole("button", { name: "Back to Volumes" }),
		);
		await within(frame).findByRole("row", { name: "docs" });
	});

	it("says what is missing where the reader's image is not there", async () => {
		api.volumeList.mockRejectedValueOnce(
			trpcError(VOLUME_IMAGE_MISSING.absent, "UNAVAILABLE"),
		);
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		await within(frame).findByText("This volume cannot be looked into yet");
		expect(frame.textContent).toContain(
			"It needs the backup tool, which is not on this server. Run a backup once.",
		);
		await me.click(within(frame).getByRole("button", { name: "Try again" }));
		await rowOf(frame, "PG_VERSION");
	});

	it("says when there is nothing, when the list is cut and when a name cannot be shown", async () => {
		api.volumeList.mockResolvedValue(listing("/", []));
		const empty = await open(volumeHref("stack:immich", "immich_model-cache"));
		await within(empty.frame).findByText("This volume is empty.");
		empty.unmount();

		api.volumeList.mockResolvedValue({
			...listing("/", TOP),
			truncated: true,
			unshown: 2,
		});
		const cut = await open(volumeHref("stack:immich", "immich_model-cache"));
		await within(cut.frame).findByText(
			/Only the first .*2.?000 entries are shown/,
		);
		expect(cut.frame.textContent).toContain(
			"2 entries have a name that cannot be shown",
		);
		expect((await axe(cut.frame)).violations).toEqual([]);
	});

	it("takes no dropped files and does not let the browser open them", async () => {
		const { frame } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		const file = await rowOf(frame, "PG_VERSION");
		const dataTransfer = { types: ["Files"], files: [] };
		const over = fireDrag(file, "dragover", dataTransfer);
		const drop = fireDrag(file, "drop", dataTransfer);
		expect([over, drop]).toEqual([true, true]);
		await screen.findByText("Files in a volume cannot be changed here.");
	});
});

/** Fires a drag event; true when the page took it (the browser does nothing of its own with it). */
function fireDrag(on: Element, type: string, dataTransfer: unknown) {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
	on.dispatchEvent(event);
	return event.defaultPrevented;
}

describe("getting there and back", () => {
	it("on the phone: the places list has the volumes, and Back goes up a folder, to the group, to the places", async () => {
		const { frame, me } = await open("/files", "phone");
		const head = await within(frame).findByRole("button", {
			name: "Volumes",
		});
		await me.click(head);
		const list = within(frame).getByRole("list", { name: "Volumes" });
		expect(list.textContent).toContain("2 volumes");
		await me.click(within(list).getByRole("link", { name: /immich/ }));
		await me.click(
			within(await rowOf(frame, "immich_model-cache")).getByRole("button", {
				name: "immich_model-cache",
			}),
		);
		await me.click(await within(frame).findByRole("button", { name: "base" }));
		await rowOf(frame, "inner.bin");
		// the navigation bar's, not the banner's "Back to your files"
		const back = () =>
			screen.getByRole("button", { name: /^Back(?! to your files)/ });
		await me.click(back());
		await rowOf(frame, "PG_VERSION");
		await me.click(back());
		await banner(frame, "Stack immich");
		await me.click(back());
		await within(frame).findByRole("list", { name: "Volumes" });
	});

	it("shows the same folder after a reload", async () => {
		const { frame } = await open(
			volumeHref("stack:immich", "immich_model-cache", "/base"),
		);
		await rowOf(frame, "inner.bin");
		expect(api.volumeList).toHaveBeenCalledWith(
			{ volume: "immich_model-cache", path: "/base" },
			expect.anything(),
		);
	});

	it("asks before unsaved text is dropped on the way to a volume", async () => {
		const { frame, me } = await open(`/files?path=${encodeURIComponent(HOME)}`);
		await me.dblClick(
			await within(frame).findByRole("row", { name: "notes.txt" }),
		);
		await me.type(
			await within(frame).findByLabelText("Contents of notes.txt"),
			"more",
		);
		const nav = await places(frame);
		await me.click(await volumesHead(nav));
		await me.click(within(nav).getByRole("button", { name: /immich/ }));
		const question = await screen.findByRole("dialog");
		await me.click(
			within(question).getByRole("button", { name: /Keep editing/i }),
		);
		expect(within(frame).getByLabelText("Contents of notes.txt")).toBeTruthy();
		expect(within(frame).queryByRole("region", { name: "Stack immich" })).toBe(
			null,
		);
	});
});

/** From here on it is `ms` later for whatever asks the clock: that is how the age of the list is told. */
const clock = Date.now.bind(Date);
const later = (ms: number) => {
	vi.spyOn(Date, "now").mockImplementation(() => clock() + ms);
};

const changed = (name: string, over: Partial<VolumePlace>) =>
	PLACES.map((p) => (p.name === name ? { ...p, ...over } : p));
const withWriter = changed("immich_model-cache", {
	database: true,
	usedBy: [
		user("immich_ml", "/cache"),
		user("model_db", "/var/lib/mysql", true),
	],
});

describe("a window that is left open while the list changes", () => {
	it("reads the list again at Refresh on a volume page, not only the folder", async () => {
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		await rowOf(frame, "PG_VERSION");
		api.places.mockResolvedValue(withWriter);
		await me.click(within(frame).getByRole("button", { name: "Refresh" }));
		const head = await banner(frame, "immich_model-cache");
		await waitFor(() =>
			expect(head.textContent).toContain("used by immich_ml, model_db"),
		);
		expect(api.volumeList).toHaveBeenCalledTimes(2);
	});

	it("asks before a download about a database that started after the list was read", async () => {
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		const file = await rowOf(frame, "PG_VERSION");
		api.places.mockResolvedValue(withWriter);
		later(10_000);
		await me.click(file);
		const question = await screen.findByRole("dialog", {
			name: "Download “PG_VERSION”?",
		});
		expect(question.textContent).toContain("model_db is running and writing");
		expect(api.prepare).not.toHaveBeenCalled();
	});

	it("does not ask where the database has stopped since the list was read", async () => {
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_pgdata"),
		);
		const file = await rowOf(frame, "PG_VERSION");
		api.places.mockResolvedValue(
			changed("immich_pgdata", { database: false, usedBy: [] }),
		);
		later(10_000);
		await me.click(file);
		await waitFor(() => expect(clicked).toHaveLength(1));
		expect(screen.queryByRole("dialog", { name: /Download/ })).toBeNull();
	});

	it("reads a list that has grown old again on the way to another group", async () => {
		const { frame, me } = await open(groupHref("stack:immich"));
		await rowOf(frame, "immich_pgdata");
		const nav = await places(frame);
		await me.click(await volumesHead(nav));
		api.places.mockResolvedValue([
			...PLACES,
			place({ name: "jellyfin_new", owner: jellyfin }),
		]);
		later(61_000);
		await me.click(within(nav).getByRole("button", { name: /jellyfin/ }));
		await rowOf(frame, "jellyfin_new");
	});

	it("reads a list that has grown old again when the group of the sidebar is unfolded", async () => {
		const { frame, me } = await open();
		const nav = await places(frame);
		const head = await volumesHead(nav);
		api.places.mockResolvedValue([...PLACES, place({ name: "another" })]);
		later(61_000);
		await me.click(head);
		await waitFor(() => expect(head.parentElement?.textContent).toContain("8"));
	});
});

describe("a download where the list cannot be read", () => {
	const UNKNOWN =
		"neod could not check whether something is writing in this volume.";
	const gone = () => trpcError("Docker does not answer", "UNAVAILABLE");
	const question = () =>
		screen.findByRole("dialog", { name: "Download “PG_VERSION”?" });

	it("asks, and says that it could not check, where the list it has names no database", async () => {
		const { frame, me, queryClient } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		const file = await rowOf(frame, "PG_VERSION");
		// as the panel's own client does: a failed call is made again, which a download does not wait for
		queryClient.setDefaultOptions({ queries: { retry: 2, retryDelay: 0 } });
		const reads = api.places.mock.calls.length;
		api.places.mockRejectedValue(gone());
		later(10_000);
		await me.click(file);
		const dialog = await question();
		expect(dialog.textContent).toContain(UNKNOWN);
		expect(api.prepare).not.toHaveBeenCalled();
		expect(api.places).toHaveBeenCalledTimes(reads + 1);
		await me.click(
			within(dialog).getByRole("button", { name: "Download anyway" }),
		);
		await waitFor(() => expect(clicked).toHaveLength(1));
	});

	it("asks with the database the list it has names, and downloads nothing at Cancel", async () => {
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_pgdata"),
		);
		const file = await rowOf(frame, "PG_VERSION");
		api.places.mockRejectedValue(gone());
		later(10_000);
		await me.click(file);
		const dialog = await question();
		expect(dialog.textContent).toContain(
			"immich_postgres is running and writing to these files.",
		);
		expect(dialog.textContent).not.toContain(UNKNOWN);
		await me.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(api.prepare).not.toHaveBeenCalled();
		expect(clicked).toEqual([]);
	});

	it("shows that it is working while the list is read, takes no second click, and asks after 5 seconds", async () => {
		const { frame } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		const row = await rowOf(frame, "PG_VERSION");
		const button = within(row).getByRole<HTMLButtonElement>("button", {
			name: "PG_VERSION",
		});
		const reads = api.places.mock.calls.length;
		api.places.mockReturnValue(new Promise(() => {}));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		onTestFinished(() => void vi.useRealTimers());
		vi.setSystemTime(Date.now() + 10_000);

		fireEvent.click(button);
		await waitFor(() =>
			expect(button.getAttribute("aria-disabled")).toBe("true"),
		);
		expect(button.getAttribute("aria-busy")).toBe("true");
		fireEvent.click(button);
		fireEvent.click(row);
		await act(() => vi.advanceTimersByTimeAsync(4_000));
		expect(screen.queryByRole("dialog", { name: /Download/ })).toBeNull();
		await act(() => vi.advanceTimersByTimeAsync(1_500));

		expect((await question()).textContent).toContain(UNKNOWN);
		expect(api.places).toHaveBeenCalledTimes(reads + 1);
		expect(api.prepare).not.toHaveBeenCalled();
		expect(button.getAttribute("aria-disabled")).toBeNull();
	});

	it("downloads nothing once the volume was left while the list was read", async () => {
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		const file = await rowOf(frame, "PG_VERSION");
		let answer: (places: VolumePlace[]) => void = () => {};
		const reads = api.places.mock.calls.length;
		api.places.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		later(10_000);
		await me.click(file);
		await waitFor(() => expect(api.places).toHaveBeenCalledTimes(reads + 1));
		await me.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		await waitFor(() => expect(file.isConnected).toBe(false));
		await act(async () => answer(PLACES));
		await act(() => new Promise((done) => setTimeout(done, 50)));
		expect(api.prepare).not.toHaveBeenCalled();
		expect(clicked).toEqual([]);
	});

	it("goes by a read of its own, not by one that began before the click", async () => {
		const { frame, me } = await open(
			volumeHref("stack:immich", "immich_model-cache"),
		);
		await rowOf(frame, "PG_VERSION");
		let answerOld: (places: VolumePlace[]) => void = () => {};
		const reads = api.places.mock.calls.length;
		api.places.mockReturnValueOnce(
			new Promise((resolve) => {
				answerOld = resolve;
			}),
		);
		await me.click(within(frame).getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(api.places).toHaveBeenCalledTimes(reads + 1));
		api.places.mockResolvedValue(withWriter);
		await me.click(await rowOf(frame, "PG_VERSION"));
		answerOld(PLACES);
		expect((await question()).textContent).toContain("model_db is running");
		expect(api.places).toHaveBeenCalledTimes(reads + 2);
		expect(api.prepare).not.toHaveBeenCalled();
	});
});

describe("what a row says", () => {
	it("names who uses a volume of a stopped stack while a container of another app runs on it", async () => {
		api.places.mockResolvedValue(
			changed("shelf_books", {
				usedBy: [
					{ ...user("shelf_web", "/books"), running: false },
					user("backup-tool", "/data"),
				],
			}),
		);
		const { frame } = await open(groupHref("stack:shelf"));
		const row = await rowOf(frame, "shelf_books");
		expect(row.textContent).toContain("backup-tool · /data");
		expect(row.textContent).not.toContain("Not running");
	});

	it("marks a NAS volume as on the NAS, whatever it is closed for", async () => {
		api.places.mockResolvedValue(
			changed("jellyfin_music", { closed: "Disconnected" }),
		);
		const { frame } = await open(groupHref("project:jellyfin"));
		const row = await rowOf(frame, "jellyfin_music");
		expect(within(row).getByText("On the NAS")).toBeTruthy();
		expect(row.textContent).toContain("Disconnected");
		expect(row.textContent).not.toContain("NAS does not answer");
	});

	it("says a refusal of this network as it is, on the page as in the sidebar", async () => {
		const sentence = refusalMessage("docker", "tailscale", "view");
		api.places.mockRejectedValue(trpcError(sentence, "FORBIDDEN"));
		const { frame } = await open(groupHref("stack:immich"));
		await within(frame).findByText(sentence);
		expect(frame.textContent).not.toContain("Docker does not answer");
	});
});

describe("a name the address could garble", () => {
	it.each(["2024", "1e5", "true", "null"])(
		"opens the volume named %s",
		async (name) => {
			api.places.mockResolvedValue([
				place({ name, owner: immich, usedBy: [user("immich_ml", "/x")] }),
			]);
			const { frame, me } = await open(groupHref("stack:immich"));
			await me.click(
				within(await rowOf(frame, name)).getByRole("button", { name }),
			);
			await rowOf(frame, "PG_VERSION");
			expect(api.volumeList).toHaveBeenCalledWith(
				{ volume: name, path: "/" },
				expect.anything(),
			);
		},
	);

	it("opens the group of a project whose label was written by hand", async () => {
		const owner = { kind: "project", name: "My films (old) & more" } as const;
		api.places.mockResolvedValue([place({ name: "films", owner })]);
		const { frame, me } = await open();
		const nav = await places(frame);
		await me.click(await volumesHead(nav));
		await me.click(within(nav).getByRole("button", { name: /My films/ }));
		await banner(frame, "Project My films (old) & more");
		await rowOf(frame, "films");
	});
});

const MEDIA = [
	entry({ name: "a.png" }),
	entry({ name: "b.jpg" }),
	entry({ name: "clip.mp4" }),
	entry({ name: "doc.pdf" }),
	entry({ name: "notes.txt" }),
	entry({ name: "page.HTML" }),
	entry({ name: "r.md" }),
	entry({ name: "secrets.env", secret: true }),
	entry({ name: "tone.mp3" }),
	entry({ name: "base", type: "dir" }),
];
const PLAIN = volumeHref("stack:immich", "immich_model-cache");
const DB = volumeHref("stack:immich", "immich_pgdata");
const LINK = "/api/docker/volume-file?ticket=";
const text = (content: string) => ({
	kind: "text",
	content,
	size: content.length,
});
const never = () => new Promise<never>(() => {});

/** The folder above, with a link per file and per asking: `a.png-1`, `a.png-2`. */
function media() {
	let links = 0;
	api.volumeList.mockImplementation(async ({ path }: { path: string }) =>
		listing(path, path === "/" ? MEDIA : [entry({ name: "inner.bin" })]),
	);
	api.prepare.mockImplementation(async ({ path }: { path: string }) => ({
		ticket: `${path.slice(1)}-${++links}`,
		name: path.slice(1),
		size: 10,
		secret: false,
	}));
	api.openText.mockImplementation(async ({ path }: { path: string }) =>
		text(`inside ${path}\n`),
	);
}

const rowButton = async (frame: HTMLElement, name: string) =>
	within(await rowOf(frame, name)).getByRole("button", { name });
const preview = (name: string) => screen.findByRole("dialog", { name });
/** The signal of the nth call of openText: what ends the container that reads. */
const signalOf = (nth: number) =>
	(api.openText.mock.calls[nth]?.[1] as { signal: AbortSignal } | undefined)
		?.signal as AbortSignal;

describe("opening a file of a volume", () => {
	beforeEach(() => {
		media();
		vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
	});

	it("shows a text read only, in the dialog of own files, after one read", async () => {
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "notes.txt"));
		const dialog = await preview("notes.txt");
		const editor = await within(dialog).findByLabelText(
			"Contents of notes.txt",
		);
		expect(editor.textContent).toContain("inside /notes.txt");
		expect(api.openText).toHaveBeenCalledTimes(1);
		expect(api.openText.mock.calls[0]?.[0]).toEqual({
			volume: "immich_model-cache",
			path: "/notes.txt",
		});
		// no Edit, and nothing to step to from a text
		for (const name of ["Edit", "Previous", "Next"])
			expect(within(dialog).queryByRole("button", { name })).toBeNull();
		expect(api.prepare).not.toHaveBeenCalled();
		await me.click(within(dialog).getByRole("button", { name: "Download" }));
		await waitFor(() => expect(clicked).toEqual([`${LINK}notes.txt-1`]));
		expect(api.prepare).toHaveBeenCalledWith({
			volume: "immich_model-cache",
			path: "/notes.txt",
		});
	});

	it("opens a file that may hold a secret like the others, with its badge and no sign-in", async () => {
		const { frame, me } = await open(PLAIN);
		const row = await rowOf(frame, "secrets.env");
		expect(within(row).getByText("May hold a secret")).toBeTruthy();
		await me.click(row);
		const dialog = await preview("secrets.env");
		await within(dialog).findByLabelText("Contents of secrets.env");
		expect(screen.queryByLabelText(/password/i)).toBeNull();
	});

	it("shows pictures through a link of their own, and steps from one to the next", async () => {
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "a.png"));
		const dialog = await preview("a.png");
		const img = await within(dialog).findByRole("img", { name: "a.png" });
		expect(img.getAttribute("src")).toBe(`${LINK}a.png-1`);
		// the dialog is run twice by React in development: one link all the same
		expect(api.prepare).toHaveBeenCalledTimes(1);
		expect(api.prepare.mock.calls[0]?.[0]).toEqual({
			volume: "immich_model-cache",
			path: "/a.png",
			show: true,
		});
		// pictures, players and Markdown: a, b, clip, r, tone
		expect(within(dialog).getByText("1 of 5")).toBeTruthy();
		await me.click(within(dialog).getByRole("button", { name: "Next" }));
		const next = await preview("b.jpg");
		expect(
			(await within(next).findByRole("img", { name: "b.jpg" })).getAttribute(
				"src",
			),
		).toBe(`${LINK}b.jpg-2`);
		// the picture left behind lets go of its stream
		expect(img.hasAttribute("src")).toBe(false);
		expect(api.openText).not.toHaveBeenCalled();
		expect((await axe(next)).violations).toEqual([]);
	});

	it.each([
		["clip.mp4", "video"],
		["tone.mp3", "audio"],
	])("plays %s with the players of own files", async (name, tag) => {
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, name));
		const dialog = await preview(name);
		const player = await waitFor(() => {
			const found = dialog.querySelector(`${tag}[controls]`);
			if (!found) throw new Error("no player yet");
			return found;
		});
		expect(player.getAttribute("src")).toBe(`${LINK}${name}-1`);
		expect(player.getAttribute("preload")).toBe("metadata");
		await me.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		// gone from the page and told to let go: its container stops
		expect(player.hasAttribute("src")).toBe(false);
	});

	it.each([
		["the button", "button"],
		["the arrow key", "key"],
	])(
		"asks only for the file the stepping stops at, with %s",
		async (_with, way) => {
			const { frame, me } = await open(PLAIN);
			await me.click(await rowButton(frame, "a.png"));
			const dialog = await preview("a.png");
			// a click asks at once
			expect(api.prepare).toHaveBeenCalledTimes(1);
			const next = () =>
				way === "key"
					? me.keyboard("{ArrowRight}")
					: me.click(
							within(screen.getByRole("dialog")).getByRole("button", {
								name: "Next",
							}),
						);
			within(dialog).getByRole("button", { name: "Next" }).focus();
			await next();
			await preview("b.jpg");
			await next();
			const last = await preview("clip.mp4");
			await waitFor(() => expect(last.querySelector("video")).toBeTruthy());
			// b.jpg was stepped over before its turn came
			expect(api.prepare.mock.calls.map((call) => call[0].path)).toEqual([
				"/a.png",
				"/clip.mp4",
			]);
		},
	);

	it("renders Markdown as own files do", async () => {
		api.openText.mockResolvedValue(text("# Heading\n\n<script>x</script>"));
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "r.md"));
		const dialog = await preview("r.md");
		await within(dialog).findByRole("heading", { name: "Heading" });
		expect(dialog.querySelector("script")).toBeNull();
	});

	it("only downloads an HTML file: nothing is read to show it", async () => {
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "page.HTML"));
		await waitFor(() => expect(clicked).toEqual([`${LINK}page.HTML-1`]));
		expect(api.prepare.mock.calls[0]?.[0]).toEqual({
			volume: "immich_model-cache",
			path: "/page.HTML",
		});
		expect(api.openText).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it.each([
		[{ kind: "binary", size: 3 }],
		[{ kind: "encoding", size: 3 }],
		[{ kind: "toolarge", size: 3e8 }],
	])("downloads a file that is not shown as text: %o", async (answer) => {
		api.openText.mockResolvedValue(answer);
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "notes.txt"));
		await waitFor(() => expect(clicked).toEqual([`${LINK}notes.txt-1`]));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("opens a PDF in a tab of its own, taken at the click", async () => {
		const tab = {
			opener: window as Window | null,
			location: { replace: vi.fn() },
			close: vi.fn(),
		};
		const opened = vi
			.spyOn(window, "open")
			.mockReturnValue(tab as unknown as Window);
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "doc.pdf"));
		await waitFor(() =>
			expect(tab.location.replace).toHaveBeenCalledWith(`${LINK}doc.pdf-1`),
		);
		expect(opened).toHaveBeenCalledWith("about:blank", "_blank");
		expect(tab.opener).toBeNull();
		expect(api.prepare.mock.calls[0]?.[0]).toEqual({
			volume: "immich_model-cache",
			path: "/doc.pdf",
			show: true,
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		// the next click leaves the tab that has its file alone
		await me.click(await rowButton(frame, "a.png"));
		await preview("a.png");
		expect(tab.close).not.toHaveBeenCalled();
	});

	it("closes the tab again where the PDF cannot be read", async () => {
		const tab = {
			opener: null,
			location: { replace: vi.fn() },
			close: vi.fn(),
		};
		vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
		api.prepare.mockRejectedValue(trpcError("No such volume", "NOT_FOUND"));
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "doc.pdf"));
		await screen.findByText("Could not open that");
		expect(tab.close).toHaveBeenCalled();
		expect(tab.location.replace).not.toHaveBeenCalled();
	});

	it("downloads a PDF on an iPhone, which shows only its first page in a tab", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
			"Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)",
		);
		const opened = vi.spyOn(window, "open");
		const { frame, me } = await open(PLAIN, "phone");
		await me.click(await rowButton(frame, "doc.pdf"));
		await waitFor(() => expect(clicked).toEqual([`${LINK}doc.pdf-1`]));
		expect(opened).not.toHaveBeenCalled();
	});

	it.each([
		["The file changed since it was opened; open it again", "CONFLICT"],
		["Too many files are being read; try again in a moment", "UNAVAILABLE"],
		["The NAS does not answer", "UNAVAILABLE"],
		["Docker is not running", "UNAVAILABLE"],
	] as const)(
		"says why a file does not open (%s) and reads the folder again",
		async (sentence, code) => {
			api.openText.mockRejectedValue(trpcError(sentence, code));
			const { frame, me } = await open(PLAIN);
			await me.click(await rowButton(frame, "notes.txt"));
			await screen.findByText("Could not open that");
			expect(screen.getByText(sentence)).toBeTruthy();
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(clicked).toEqual([]);
			await waitFor(() => expect(api.volumeList).toHaveBeenCalledTimes(2));
			const button = await rowButton(frame, "notes.txt");
			expect(button.getAttribute("aria-busy")).toBeNull();
		},
	);

	it("says why a picture has no link, and asks again only when told to", async () => {
		api.prepare.mockRejectedValueOnce(
			trpcError(
				"Too many files are being read; try again in a moment",
				"UNAVAILABLE",
			),
		);
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "a.png"));
		const dialog = await preview("a.png");
		await within(dialog).findByText("This file cannot be shown.");
		expect(dialog.textContent).toContain("Too many files are being read");
		expect(api.prepare).toHaveBeenCalledTimes(1);
		await me.click(within(dialog).getByRole("button", { name: "Try again" }));
		await within(dialog).findByRole("img", { name: "a.png" });
		expect(api.prepare).toHaveBeenCalledTimes(2);
	});

	/** A player that had read what the file is, and stopped at 42 s. */
	const playing = async (dialog: HTMLElement) => {
		const video = await waitFor(() => {
			const found = dialog.querySelector("video");
			if (!found) throw new Error("no player yet");
			return found;
		});
		Object.defineProperty(video, "readyState", { value: 1 });
		video.currentTime = 42;
		return video;
	};

	it("goes on where it stood with a new link after a file changed or a share went away", async () => {
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "clip.mp4"));
		const dialog = await preview("clip.mp4");
		const first = await playing(dialog);
		fireEvent.error(first);
		await within(dialog).findByText("Playing stopped.");
		expect(dialog.textContent).toContain(
			"The file may have changed or be gone, or the server could not go on reading it.",
		);
		expect(first.hasAttribute("src")).toBe(false);
		// nothing is asked for behind the person's back
		expect(api.prepare).toHaveBeenCalledTimes(1);
		await me.click(within(dialog).getByRole("button", { name: "Open again" }));
		const second = await waitFor(() => {
			const found = dialog.querySelector("video");
			if (!found) throw new Error("no player yet");
			return found;
		});
		expect(second.getAttribute("src")).toBe(`${LINK}clip.mp4-2`);
		fireEvent.loadedMetadata(second);
		expect(second.currentTime).toBe(42);
	});

	it("says that the link ran out where it is older than 4 hours", async () => {
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "clip.mp4"));
		const dialog = await preview("clip.mp4");
		const video = await playing(dialog);
		later(4 * 3_600_000 + 1_000);
		fireEvent.error(video);
		await within(dialog).findByText(
			"The link to this file has run out. Open it again to go on.",
		);
	});

	it("says that a picture could not be shown, with Download", async () => {
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "a.png"));
		const dialog = await preview("a.png");
		fireEvent.error(await within(dialog).findByRole("img"));
		await within(dialog).findByText("This file could not be shown.");
		expect(
			within(dialog).getByRole("button", { name: "Try again" }),
		).toBeTruthy();
		expect(
			within(dialog).getAllByRole("button", { name: "Download" }).length,
		).toBe(2);
	});

	it("stops the read of a file when another one is clicked while it loads", async () => {
		api.openText.mockImplementationOnce(never);
		const { frame, me } = await open(PLAIN);
		const first = await rowButton(frame, "notes.txt");
		await me.click(first);
		await waitFor(() => expect(first.getAttribute("aria-busy")).toBe("true"));
		// a second click on the same one starts nothing
		await me.click(first);
		expect(api.openText).toHaveBeenCalledTimes(1);
		expect(signalOf(0).aborted).toBe(false);
		await me.click(await rowButton(frame, "secrets.env"));
		expect(signalOf(0).aborted).toBe(true);
		await preview("secrets.env");
		expect(first.getAttribute("aria-busy")).toBeNull();
	});

	it.each([
		["another folder", "base"],
		["Back to your files", "Back to your files"],
	])("stops the read on the way to %s", async (_where, name) => {
		api.openText.mockImplementationOnce(never);
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "notes.txt"));
		await waitFor(() => expect(api.openText).toHaveBeenCalled());
		await me.click(within(frame).getByRole("button", { name }));
		await waitFor(() => expect(signalOf(0).aborted).toBe(true));
		expect(screen.queryByText("Could not open that")).toBeNull();
	});

	it("stops asking for a picture's link when the next one is stepped to", async () => {
		api.prepare.mockImplementationOnce(never);
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "a.png"));
		const dialog = await preview("a.png");
		await waitFor(() => expect(api.prepare).toHaveBeenCalled());
		const [, { signal }] = api.prepare.mock.calls[0] as [
			unknown,
			{
				signal: AbortSignal;
			},
		];
		expect(signal.aborted).toBe(false);
		await me.click(within(dialog).getByRole("button", { name: "Next" }));
		await waitFor(() => expect(signal.aborted).toBe(true));
		const next = await preview("b.jpg");
		await within(next).findByRole("img", { name: "b.jpg" });
	});

	it("stops the read of a dialog that is closed while its text loads", async () => {
		api.openText.mockImplementation(never);
		const { frame, me } = await open(PLAIN);
		await me.click(await rowButton(frame, "r.md"));
		const dialog = await preview("r.md");
		await waitFor(() => expect(api.openText).toHaveBeenCalled());
		const last = api.openText.mock.calls.length - 1;
		await me.click(within(dialog).getByRole("button", { name: "Close" }));
		await waitFor(() => expect(signalOf(last).aborted).toBe(true));
	});

	it("is opened and closed with the keyboard, and the focus goes back to the row", async () => {
		const { frame, me } = await open(PLAIN);
		for (const name of ["notes.txt", "a.png"]) {
			const button = await rowButton(frame, name);
			button.focus();
			await me.keyboard("{Enter}");
			const dialog = await preview(name);
			expect(dialog.contains(document.activeElement)).toBe(true);
			await me.keyboard("{Escape}");
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
			await waitFor(() => expect(document.activeElement).toBe(button));
		}
	});

	it("asks before the download from the dialog where a database is writing", async () => {
		const { frame, me } = await open(DB);
		await me.click(await rowButton(frame, "a.png"));
		const dialog = await preview("a.png");
		await me.click(within(dialog).getByRole("button", { name: "Download" }));
		const question = await screen.findByRole("dialog", {
			name: "Download “a.png”?",
		});
		await me.click(
			within(question).getByRole("button", { name: "Download anyway" }),
		);
		await waitFor(() => expect(clicked).toHaveLength(1));
		expect(await preview("a.png")).toBeTruthy();
	});

	it("opens nothing from Tailscale at view level: the names and the sentence only", async () => {
		api.access.mockReturnValue({
			network: "tailscale",
			levels: { files: "full", docker: "view" },
		});
		const { frame, me } = await open(PLAIN);
		for (const name of ["a.png", "notes.txt", "doc.pdf"])
			await me.click(await rowOf(frame, name));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(api.openText).not.toHaveBeenCalled();
		expect(api.prepare).not.toHaveBeenCalled();
		expect(within(frame).queryByRole("button", { name: /Actions for/ })).toBe(
			null,
		);
	});
});

describe("Copy to…", () => {
	const DOCS = `${HOME}/docs`;
	beforeEach(() => {
		media();
		api.copyOut.mockResolvedValue({ name: "a.png", size: 10 });
	});

	const chooseCopy = async (
		me: ReturnType<typeof userEvent.setup>,
		frame: HTMLElement,
		name: string,
	) => {
		await me.click(
			within(await rowOf(frame, name)).getByRole("button", {
				name: `Actions for ${name}`,
			}),
		);
		await me.click(await screen.findByRole("menuitem", { name: "Copy to…" }));
	};
	const picker = () => screen.findByRole("dialog", { name: "Copy 1 item to…" });

	it("copies one file into a folder chosen in the folder picker, starting in Home", async () => {
		const { frame, me } = await open(PLAIN);
		await chooseCopy(me, frame, "a.png");
		const dialog = await picker();
		await me.click(await within(dialog).findByRole("button", { name: "docs" }));
		await me.click(
			within(dialog).getByRole("button", { name: "Copy to docs" }),
		);
		await screen.findByText(`Copied “a.png” to ${DOCS}`);
		expect(api.copyOut.mock.calls[0]?.[0]).toEqual({
			volume: "immich_model-cache",
			path: "/a.png",
			dir: DOCS,
			name: "a.png",
			id: expect.any(String),
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(api.prepare).not.toHaveBeenCalled();
	});

	/** The picker, open for a.png, with its folders listed; the name field and the button that copies. */
	const named = async () => {
		const { frame, me } = await open(PLAIN);
		await chooseCopy(me, frame, "a.png");
		const dialog = await picker();
		await within(dialog).findByRole("button", { name: "docs" });
		const field = within(dialog).getByRole<HTMLInputElement>("textbox", {
			name: "Name",
		});
		const go = () =>
			within(dialog).getByRole<HTMLButtonElement>("button", {
				name: /^Copy to /,
			});
		const retype = async (name: string) => {
			await me.clear(field);
			if (name !== "") await me.type(field, name);
		};
		return { me, dialog, field, go, retype };
	};

	it("copies under the name that is typed, which starts as the file's", async () => {
		const { me, field, go, retype } = await named();
		expect(field.value).toBe("a.png");
		await retype("second.png");
		await me.click(go());
		await screen.findByText(`Copied “second.png” to ${HOME}`);
		expect(api.copyOut.mock.calls[0]?.[0]).toEqual({
			volume: "immich_model-cache",
			path: "/a.png",
			dir: HOME,
			name: "second.png",
			id: expect.any(String),
		});
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says at the field what a name cannot be, and which one is there already", async () => {
		const { me, dialog, field, go, retype } = await named();
		for (const [name, words] of [
			["x/y", "A name cannot contain /"],
			["..", "That name is not allowed"],
			["", "Enter a name"],
			// a file of the folder the copy would go to
			["notes.txt", "Already exists"],
		] as const) {
			await retype(name);
			expect(within(dialog).getByText(words), name).toBeTruthy();
			expect(field.getAttribute("aria-invalid"), name).toBe("true");
			expect(go().disabled, name).toBe(true);
		}
		await me.type(field, "{Enter}");
		expect(api.copyOut).not.toHaveBeenCalled();
	});

	it("says at the field that the server found the name taken, and takes another one", async () => {
		api.copyOut.mockRejectedValueOnce(trpcError("Already exists", "CONFLICT"));
		const { me, dialog, go, retype } = await named();
		await me.click(go());
		await within(dialog).findByText("Already exists");
		expect(api.copyOut.mock.calls[0]?.[0]).toMatchObject({
			dir: HOME,
			name: "a.png",
		});
		expect(go().disabled).toBe(true);
		await retype("a-2.png");
		expect(within(dialog).queryByText("Already exists")).toBeNull();
		await me.click(go());
		await screen.findByText(`Copied “a-2.png” to ${HOME}`);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says what else the server refused, and may be tried again", async () => {
		api.copyOut.mockRejectedValueOnce(
			trpcError(
				"The file could not be read from the volume to its end; nothing was copied",
				"UNAVAILABLE",
			),
		);
		const { me, dialog, go } = await named();
		await me.click(go());
		await within(dialog).findByText(/nothing was copied/);
		expect(go().disabled).toBe(false);
		await me.click(go());
		await screen.findByText(`Copied “a.png” to ${HOME}`);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("has no name field where files of this server are copied", async () => {
		const { frame, me } = await open(`/files?path=${encodeURIComponent(HOME)}`);
		await me.click(
			within(
				await within(frame).findByRole("row", { name: "notes.txt" }),
			).getByRole("button", { name: "Actions for notes.txt" }),
		);
		await me.click(await screen.findByRole("menuitem", { name: "Copy to…" }));
		const dialog = await picker();
		expect(within(dialog).queryByRole("textbox", { name: "Name" })).toBeNull();
	});

	/** A copy that runs until the test says how it ended, as the server would: a stop alone settles nothing. */
	const hanging = () => {
		const copy = {
			done: () => {},
			fail: (_message: string) => {},
		};
		api.stopCopy.mockResolvedValue({ ok: true });
		api.copyOut.mockImplementationOnce(
			() =>
				new Promise((resolve, reject) => {
					copy.done = () => resolve({ name: "a.png", size: 10 });
					copy.fail = (message) => reject(trpcError(message, "UNAVAILABLE"));
				}),
		);
		return copy;
	};
	const startCopy = async (
		me: ReturnType<typeof userEvent.setup>,
		frame: HTMLElement,
	) => {
		await chooseCopy(me, frame, "a.png");
		const dialog = await picker();
		await within(dialog).findByRole("button", { name: "docs" });
		await me.click(within(dialog).getByRole("button", { name: /^Copy to / }));
		await waitFor(() => expect(api.copyOut).toHaveBeenCalled());
		return dialog;
	};
	const STOPPED = "Copy stopped. Nothing was copied.";

	it.each([
		["the Stop button", "stop"],
		["closing the dialog", "close"],
		["Escape", "escape"],
		["leaving the volume", "leave"],
	])(
		"asks the server to stop a running copy with %s, and says what it answers",
		async (_with, way) => {
			const copy = hanging();
			const { frame, me } = await open(PLAIN);
			const dialog = await startCopy(me, frame);
			expect(api.stopCopy).not.toHaveBeenCalled();
			expect(
				within(dialog).queryByRole("button", { name: "Cancel" }),
			).toBeNull();
			if (way === "stop")
				await me.click(within(dialog).getByRole("button", { name: "Stop" }));
			else if (way === "close")
				await me.click(within(dialog).getByRole("button", { name: "Close" }));
			else if (way === "escape") await me.keyboard("{Escape}");
			else
				await me.click(
					within(frame).getByRole("button", { name: "Back to your files" }),
				);
			await waitFor(() => expect(api.stopCopy).toHaveBeenCalledTimes(1));
			expect(api.stopCopy.mock.calls[0]?.[0]).toEqual({
				id: api.copyOut.mock.calls[0]?.[0].id,
			});
			// nothing is said before the server has
			expect(screen.queryByText(STOPPED)).toBeNull();
			copy.fail(STOPPED);
			await screen.findByText(STOPPED);
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
			expect(screen.queryByText(/Could not copy/)).toBeNull();
		},
	);

	it.each([
		["stays", false],
		["has left the volume", true],
	])(
		"says that it was copied where the stop came too late and the person %s",
		async (_who, leaves) => {
			const copy = hanging();
			const { frame, me } = await open(PLAIN);
			const dialog = await startCopy(me, frame);
			await me.click(
				leaves
					? within(frame).getByRole("button", { name: "Back to your files" })
					: within(dialog).getByRole("button", { name: "Stop" }),
			);
			await waitFor(() => expect(api.stopCopy).toHaveBeenCalled());
			copy.done();
			await screen.findByText(`Copied “a.png” to ${HOME}`);
			expect(screen.queryByText(STOPPED)).toBeNull();
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		},
	);

	// `onClose` clears "what is being copied" of the view, which may be another copy by the time this one ends
	it("does not call its owner back once it is gone", async () => {
		const copy = hanging();
		const closed = vi.fn();
		const me = userEvent.setup();
		const view = render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<ConfirmProvider>
						<VolumeCopy
							volume="immich_model-cache"
							path="/a.png"
							name="a.png"
							onClose={closed}
						/>
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		const dialog = await picker();
		await within(dialog).findByRole("button", { name: "docs" });
		await me.click(within(dialog).getByRole("button", { name: /^Copy to / }));
		await waitFor(() => expect(api.copyOut).toHaveBeenCalled());
		view.rerender(<span />);
		await waitFor(() => expect(api.stopCopy).toHaveBeenCalled());
		await act(async () => copy.done());
		expect(closed).not.toHaveBeenCalled();
	});

	// the old file of that name is there for anyone who looks: only the server knows that nothing was copied
	it("says what the server refused, not that it copied, when a stop crossed the answer", async () => {
		const copy = hanging();
		const { frame, me } = await open(PLAIN);
		const dialog = await startCopy(me, frame);
		host.nodes.set(`${HOME}/a.png`, { type: "file", content: "old" });
		await me.click(within(dialog).getByRole("button", { name: "Stop" }));
		copy.fail("Already exists");
		await within(dialog).findByText("Already exists");
		expect(screen.queryByText(/Copied/)).toBeNull();
		expect(screen.queryByText(STOPPED)).toBeNull();
	});

	// after the last byte the answer may take long, and the button would seem to do nothing
	it("says that it may be too late when the copy still runs a second after Stop", async () => {
		const copy = hanging();
		const { frame, me } = await open(PLAIN);
		const dialog = await startCopy(me, frame);
		const late = /it may be too late to stop/;
		expect(within(dialog).queryByText(late)).toBeNull();
		await me.click(within(dialog).getByRole("button", { name: "Stop" }));
		expect(within(dialog).queryByText(late)).toBeNull();
		await within(dialog).findByText(late, undefined, { timeout: 3000 });
		copy.done();
		await screen.findByText(`Copied “a.png” to ${HOME}`);
	});

	// as after a log out: the desktop goes once the session has ended, and no stop can be asked for any more
	it("ends the copy's own call where the stop is refused once the view is gone", async () => {
		api.stopCopy.mockRejectedValue(
			trpcError("Sign in again", "UNAUTHENTICATED"),
		);
		let ended: AbortSignal | undefined;
		api.copyOut.mockImplementationOnce(
			(_input: unknown, options: { signal?: AbortSignal }) =>
				new Promise((_resolve, reject) => {
					ended = options.signal;
					options.signal?.addEventListener("abort", () =>
						reject(new Error("This operation was aborted")),
					);
				}),
		);
		const { frame, me } = await open(PLAIN);
		await startCopy(me, frame);
		expect(ended?.aborted).toBe(false);
		await me.click(
			within(frame).getByRole("button", { name: "Back to your files" }),
		);
		await waitFor(() => expect(ended?.aborted).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(screen.queryByText(/Could not/)).toBeNull();
	});

	it("says that the server could not be asked to stop", async () => {
		hanging();
		api.stopCopy.mockRejectedValueOnce(new Error("Failed to fetch"));
		const { frame, me } = await open(PLAIN);
		const dialog = await startCopy(me, frame);
		await me.click(within(dialog).getByRole("button", { name: "Stop" }));
		await screen.findByText("Could not stop the copy");
	});

	it("asks the question of a download first where a database is writing", async () => {
		const { frame, me } = await open(DB);
		await chooseCopy(me, frame, "a.png");
		const question = await screen.findByRole("dialog", {
			name: "Copy “a.png”?",
		});
		expect(question.textContent).toContain(
			"immich_postgres is running and writing to these files.",
		);
		await me.click(
			within(question).getByRole("button", { name: "Copy anyway" }),
		);
		await picker();
		expect(api.copyOut).not.toHaveBeenCalled();
	});

	it("is not offered where Files is view only: a copy writes there", async () => {
		api.access.mockReturnValue({
			network: "tailscale",
			levels: { files: "view", docker: "full" },
		});
		const { frame, me } = await open(PLAIN);
		const head = await banner(frame, "immich_model-cache");
		expect(head.textContent).toContain("Look and download only.");
		await me.click(
			within(await rowOf(frame, "a.png")).getByRole("button", {
				name: "Actions for a.png",
			}),
		);
		await screen.findByRole("menuitem", { name: "Download" });
		expect(screen.queryByRole("menuitem", { name: "Copy to…" })).toBeNull();
	});

	it("says so where no database writes", async () => {
		const { frame } = await open(PLAIN);
		const head = await banner(frame, "immich_model-cache");
		expect(head.textContent).toContain("Look, download and copy only.");
		expect(head.textContent).not.toContain("A database is writing");
	});
});
