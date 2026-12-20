import {
	type AppRef,
	type DesktopApp,
	type DesktopPrefs,
	defaultDesktopPrefs,
	type ServiceApp,
} from "@neo/shared";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { AppDrawer, type DrawerActions } from "./AppDrawer";
import { buildRegistry } from "./app-registry";
import { appsFor } from "./builtin-apps";

const apps = appsFor([
	"home",
	"machines",
	"docker",
	"desktop",
	"desktop.services",
]);
const svc = (routeId: string, label: string, title: string): ServiceApp => ({
	routeId,
	label,
	title,
	origin: `https://${label}.lab.example.test`,
	owner: { kind: "stack", name: label },
	auth: "neo",
	frame: "ok",
	checkedAt: null,
});
const WIKI = svc("aaaaaaaaaaaa", "wiki", "Wiki");
const GRAFANA = svc("bbbbbbbbbbbb", "grafana", "Grafana");
const DOCS: DesktopApp = {
	id: "dddddddddddd",
	title: "Docs",
	url: "https://example.org/docs",
	icon: { kind: "builtin", name: "globe" },
	route: null,
	createdAt: 1,
	updatedAt: 1,
};
const ROUTED: DesktopApp = {
	...DOCS,
	id: "eeeeeeeeeeee",
	title: "Home NAS",
	url: "http://192.168.1.50:8123",
	route: {
		routeId: "cccccccccccc",
		label: "nas",
		origin: "https://nas.lab.example.test",
		auth: "neo",
		access: { kind: "any" },
		tlsInsecure: false,
		ip: "192.168.1.50",
		port: 8123,
		scheme: "http",
		disabled: null,
	},
};

const actionsMock = () =>
	({
		launch: vi.fn(),
		openInTab: vi.fn(),
		add: vi.fn(),
		edit: vi.fn(),
		customize: vi.fn(),
		remove: vi.fn(),
		recheck: vi.fn(),
	}) satisfies DrawerActions;

function Harness({
	actions,
	initial = defaultDesktopPrefs(),
	custom = [DOCS],
	onPrefsSeen,
	recents,
	openRefs,
	onOpenChangeSeen,
}: {
	actions: DrawerActions;
	initial?: DesktopPrefs;
	custom?: DesktopApp[];
	onPrefsSeen?: (p: DesktopPrefs) => void;
	recents?: AppRef[];
	openRefs?: AppRef[];
	onOpenChangeSeen?: (open: boolean) => void;
}) {
	const [prefs, setPrefs] = useState(initial);
	const [open, setOpen] = useState(true);
	const entries = buildRegistry({
		apps,
		services: [WIKI, GRAFANA],
		custom,
		prefs,
		url: { zone: "lab.example.test", panelOrigins: [], routes: [] },
	});
	return (
		<>
			<AppDrawer
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					onOpenChangeSeen?.(next);
				}}
				entries={entries}
				prefs={prefs}
				onPrefs={(next) => {
					setPrefs(next);
					onPrefsSeen?.(next);
				}}
				rows={7}
				actions={actions}
				recents={recents}
				openApps={openRefs ? new Set(openRefs) : undefined}
			/>
			{open ? null : <p>closed</p>}
		</>
	);
}

const icon = (name: string) => screen.getByRole("button", { name });
const names = () =>
	[...document.querySelectorAll<HTMLElement>("[data-dw-item]")].map(
		(el) => el.getAttribute("aria-label") ?? "",
	);
const openMenu = (name: string) =>
	fireEvent.contextMenu(screen.getByRole("button", { name }));

describe("the App Drawer", () => {
	it("shows every app as 'Name, group' in the groups neod, Services and My apps", () => {
		render(<Harness actions={actionsMock()} />);
		expect(screen.getByRole("dialog", { name: "App Drawer" })).toBeTruthy();
		expect(names()).toEqual([
			"Overview, neod",
			"Machines, neod",
			"Docker, neod",
			"App Store, neod",
			"Browser, neod",
			"Disk, neod",
			"Drop, neod",
			"Wiki, Services",
			"Grafana, Services",
			"Docs, My apps",
		]);
		for (const heading of ["neod", "Services", "My apps"])
			expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
	});

	it("a click starts the app and closes the Drawer", async () => {
		const actions = actionsMock();
		render(<Harness actions={actions} />);
		await userEvent.click(icon("Wiki, Services"));
		expect(actions.launch).toHaveBeenCalledOnce();
		expect(actions.launch.mock.calls[0]?.[0]).toMatchObject({
			ref: "svc:aaaaaaaaaaaa",
		});
		expect(screen.getByText("closed")).toBeTruthy();
	});

	it("typing filters the grid; Enter starts the best match; nothing found says so", async () => {
		const user = userEvent.setup();
		const actions = actionsMock();
		render(<Harness actions={actions} />);
		const search = screen.getByRole("searchbox", { name: "Search apps" });
		await user.type(search, "grafana");
		// the fuzzy search also finds the Disk app (its keywords hold the letters), Grafana ranks first
		expect(names()).toEqual(["Grafana, Services", "Drop, neod", "Disk, neod"]);
		expect(screen.queryByRole("heading", { name: "Services" })).toBeNull();
		await user.keyboard("{Enter}");
		expect(actions.launch.mock.calls[0]?.[0]).toMatchObject({
			ref: "svc:bbbbbbbbbbbb",
		});
	});

	it("says so when nothing matches", async () => {
		render(<Harness actions={actionsMock()} />);
		await userEvent.type(screen.getByRole("searchbox"), "zzzz");
		expect(screen.getByText(/No apps match/)).toBeTruthy();
	});

	it("Escape closes it", async () => {
		render(<Harness actions={actionsMock()} />);
		await userEvent.keyboard("{Escape}");
		expect(screen.getByText("closed")).toBeTruthy();
	});

	it("'Add app' closes the Drawer and asks the shell for the dialog", async () => {
		const actions = actionsMock();
		render(<Harness actions={actions} />);
		await userEvent.click(screen.getByRole("button", { name: /Add app/ }));
		expect(actions.add).toHaveBeenCalledOnce();
		expect(screen.getByText("closed")).toBeTruthy();
	});

	it("without an 'add' action there is no 'Add app' button, and New folder stays", () => {
		const { add: _add, ...withoutAdd } = actionsMock();
		render(<Harness actions={withoutAdd} />);
		expect(screen.queryByRole("button", { name: /Add app/ })).toBeNull();
		expect(screen.getByRole("button", { name: /New folder/ })).toBeTruthy();
	});

	it("arrow keys move over the icons; Down from the search field lands on the first", async () => {
		const user = userEvent.setup();
		render(<Harness actions={actionsMock()} />);
		screen.getByRole("searchbox").focus();
		await user.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(icon("Overview, neod"));
		await user.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(icon("Machines, neod"));
		await user.keyboard("{ArrowLeft}{ArrowLeft}");
		expect(document.activeElement).toBe(icon("Overview, neod"));
	});
});

describe("an icon's menu", () => {
	it("pins and unpins, adds to and removes from the desktop", async () => {
		const user = userEvent.setup();
		const seen: DesktopPrefs[] = [];
		render(
			<Harness actions={actionsMock()} onPrefsSeen={(p) => seen.push(p)} />,
		);
		openMenu("Wiki, Services");
		await user.click(
			await screen.findByRole("menuitem", { name: "Pin to Dock" }),
		);
		expect(seen.at(-1)?.placement.dock).toContain("svc:aaaaaaaaaaaa");

		openMenu("Wiki, Services");
		expect(
			await screen.findByRole("menuitem", { name: "Unpin from Dock" }),
		).toBeTruthy();
		await user.click(screen.getByRole("menuitem", { name: "Add to desktop" }));
		expect(seen.at(-1)?.placement.desktop).toEqual([
			{ ref: "svc:aaaaaaaaaaaa", col: 0, row: 0 },
		]);

		openMenu("Wiki, Services");
		await user.click(
			await screen.findByRole("menuitem", { name: "Remove from desktop" }),
		);
		expect(seen.at(-1)?.placement.desktop).toEqual([]);
	});

	it("a built-in app: no tab, no hide, no edit or delete; rename goes to the customize dialog", async () => {
		const user = userEvent.setup();
		const actions = actionsMock();
		render(<Harness actions={actions} />);
		openMenu("Docker, neod");
		await screen.findByRole("menuitem", { name: "Open" });
		for (const gone of [
			"Open in new tab",
			"Hide",
			"Edit…",
			"Delete…",
			"Re-check address",
		])
			expect(screen.queryByRole("menuitem", { name: gone })).toBeNull();
		await user.click(
			screen.getByRole("menuitem", { name: "Rename or change icon…" }),
		);
		expect(actions.customize.mock.calls[0]?.[0]).toMatchObject({
			ref: "builtin:docker",
		});
	});

	it("a detected app can be opened in a tab, renamed and hidden; hidden apps come back from the foot of the Drawer", async () => {
		const user = userEvent.setup();
		const actions = actionsMock();
		render(<Harness actions={actions} />);
		openMenu("Wiki, Services");
		await user.click(
			await screen.findByRole("menuitem", { name: "Open in new tab" }),
		);
		expect(actions.openInTab.mock.calls[0]?.[0]).toMatchObject({
			ref: "svc:aaaaaaaaaaaa",
		});

		openMenu("Wiki, Services");
		await user.click(await screen.findByRole("menuitem", { name: "Hide" }));
		expect(names()).not.toContain("Wiki, Services");
		const toggle = screen.getByRole("button", {
			name: /Show hidden apps \(1\)/,
		});
		await user.click(toggle);
		expect(names()).toContain("Wiki, Services");

		openMenu("Wiki, Services");
		await user.click(
			await screen.findByRole("menuitem", { name: "Show in the Drawer" }),
		);
		expect(screen.queryByRole("button", { name: /hidden apps/ })).toBeNull();
		expect(names()).toContain("Wiki, Services");
	});

	it("Refresh icon is in the menu of a service and of a routed custom app, not of a built-in app or a plain link", async () => {
		const user = userEvent.setup();
		const actions = { ...actionsMock(), refreshIcon: vi.fn() };
		render(<Harness actions={actions} custom={[DOCS, ROUTED]} />);

		openMenu("Wiki, Services");
		await user.click(
			await screen.findByRole("menuitem", { name: "Refresh icon" }),
		);
		expect(actions.refreshIcon.mock.calls[0]?.[0]).toMatchObject({
			ref: "svc:aaaaaaaaaaaa",
		});

		openMenu("Home NAS, My apps");
		await user.click(
			await screen.findByRole("menuitem", { name: "Refresh icon" }),
		);
		expect(actions.refreshIcon.mock.calls[1]?.[0]).toMatchObject({
			ref: "app:eeeeeeeeeeee",
		});

		for (const title of ["Docker, neod", "Docs, My apps"]) {
			openMenu(title);
			await screen.findByRole("menuitem", { name: "Open" });
			expect(
				screen.queryByRole("menuitem", { name: "Refresh icon" }),
			).toBeNull();
			await user.keyboard("{Escape}");
		}
	});

	it("without a refreshIcon action there is no such menu item", async () => {
		render(<Harness actions={actionsMock()} />);
		openMenu("Wiki, Services");
		await screen.findByRole("menuitem", { name: "Open" });
		expect(screen.queryByRole("menuitem", { name: "Refresh icon" })).toBeNull();
	});

	it("a custom app: Edit, Re-check address (when routed) and Delete", async () => {
		const user = userEvent.setup();
		const actions = actionsMock();
		render(<Harness actions={actions} custom={[DOCS, ROUTED]} />);
		openMenu("Docs, My apps");
		await screen.findByRole("menuitem", { name: "Edit…" });
		expect(
			screen.queryByRole("menuitem", { name: "Re-check address" }),
		).toBeNull();
		expect(
			screen.queryByRole("menuitem", { name: "Rename or change icon…" }),
		).toBeNull();
		await user.keyboard("{Escape}");

		openMenu("Home NAS, My apps");
		await user.click(
			await screen.findByRole("menuitem", { name: "Re-check address" }),
		);
		expect(actions.recheck.mock.calls[0]?.[0]).toMatchObject({
			ref: "app:eeeeeeeeeeee",
		});
		openMenu("Home NAS, My apps");
		await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
		expect(actions.remove.mock.calls[0]?.[0]).toMatchObject({
			ref: "app:eeeeeeeeeeee",
		});
	});

	it("Move later and Move earlier reorder an app among its group", async () => {
		const user = userEvent.setup();
		const seen: DesktopPrefs[] = [];
		render(
			<Harness actions={actionsMock()} onPrefsSeen={(p) => seen.push(p)} />,
		);
		openMenu("Wiki, Services");
		// the first of its group has no 'Move earlier'
		await screen.findByRole("menuitem", { name: "Move later" });
		expect(screen.queryByRole("menuitem", { name: "Move earlier" })).toBeNull();
		await user.click(screen.getByRole("menuitem", { name: "Move later" }));
		expect(names().filter((n) => n.endsWith("Services"))).toEqual([
			"Grafana, Services",
			"Wiki, Services",
		]);
		expect(seen.at(-1)?.placement.drawer.order).toEqual([
			"svc:bbbbbbbbbbbb",
			"svc:aaaaaaaaaaaa",
		]);
	});
});

describe("folders", () => {
	it("'Move to a new folder' makes one and opens it; it can be renamed and deleted", async () => {
		const user = userEvent.setup();
		const seen: DesktopPrefs[] = [];
		render(
			<Harness actions={actionsMock()} onPrefsSeen={(p) => seen.push(p)} />,
		);
		openMenu("Wiki, Services");
		await user.click(
			await screen.findByRole("menuitem", { name: "Move to a new folder" }),
		);
		const panel = await screen.findByRole("group", {
			name: "Folder New folder",
		});
		// the app moved from its group into the folder
		expect(
			within(panel).getByRole("button", { name: "Wiki, Services" }),
		).toBeTruthy();
		expect(
			screen.getAllByRole("button", { name: "Wiki, Services" }),
		).toHaveLength(1);
		expect(icon("New folder, folder").getAttribute("aria-expanded")).toBe(
			"true",
		);

		const input = within(panel).getByRole("textbox", { name: "Folder name" });
		await user.clear(input);
		await user.type(input, "Ops{Enter}");
		expect(seen.at(-1)?.placement.drawer.folders[0]?.title).toBe("Ops");
		expect(icon("Ops, folder")).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "Delete folder" }));
		expect(seen.at(-1)?.placement.drawer.folders).toEqual([]);
		// the app is back in its group
		expect(names()).toContain("Wiki, Services");
	});

	it("'New folder' makes an empty one; dropping an icon onto another makes a folder with both", async () => {
		const user = userEvent.setup();
		const seen: DesktopPrefs[] = [];
		render(
			<Harness actions={actionsMock()} onPrefsSeen={(p) => seen.push(p)} />,
		);
		await user.click(screen.getByRole("button", { name: /New folder/ }));
		expect(await screen.findByText(/Empty\./)).toBeTruthy();
		expect(seen.at(-1)?.placement.drawer.folders).toHaveLength(1);

		const dt = { setData: vi.fn(), effectAllowed: "" };
		fireEvent.dragStart(icon("Machines, neod"), { dataTransfer: dt });
		fireEvent.dragOver(icon("Docker, neod"), { dataTransfer: dt });
		fireEvent.drop(icon("Docker, neod"), { dataTransfer: dt });
		const folders = seen.at(-1)?.placement.drawer.folders ?? [];
		expect(folders).toHaveLength(2);
		expect(folders[1]?.refs).toEqual(["builtin:docker", "builtin:machines"]);

		// dropping onto the folder tile adds
		fireEvent.dragStart(icon("Wiki, Services"), { dataTransfer: dt });
		// two folders are called "New folder"; the empty one was made first
		const [emptyOne] = screen.getAllByRole("button", {
			name: "New folder, folder",
		});
		if (emptyOne) fireEvent.drop(emptyOne, { dataTransfer: dt });
		expect(seen.at(-1)?.placement.drawer.folders[0]?.refs).toEqual([
			"svc:aaaaaaaaaaaa",
		]);
	});

	it("a drop of an icon on itself does nothing", () => {
		const seen: DesktopPrefs[] = [];
		render(
			<Harness actions={actionsMock()} onPrefsSeen={(p) => seen.push(p)} />,
		);
		const dt = { setData: vi.fn(), effectAllowed: "" };
		fireEvent.dragStart(icon("Wiki, Services"), { dataTransfer: dt });
		fireEvent.drop(icon("Wiki, Services"), { dataTransfer: dt });
		expect(seen).toEqual([]);
	});
});

const WIKI_URL = "/api/desktop/icon/aaaaaaaaaaaa?v=0123456789ab";
const NAS_URL = "/api/desktop/icon/cccccccccccc?v=ba9876543210";
const withIcons = [
	{ ...WIKI, iconUrl: WIKI_URL },
	{ ...GRAFANA, iconUrl: null },
];
const NAS_SERVICE: ServiceApp = {
	...svc("cccccccccccc", "nas", "nas"),
	owner: { kind: "app", name: "Home NAS" },
	iconUrl: NAS_URL,
};

function Icons({
	services = withIcons,
	custom = [DOCS],
	initial = defaultDesktopPrefs(),
}: {
	services?: ServiceApp[];
	custom?: DesktopApp[];
	initial?: DesktopPrefs;
}) {
	const entries = buildRegistry({
		apps,
		services,
		custom,
		prefs: initial,
		url: { zone: "lab.example.test", panelOrigins: [], routes: [] },
	});
	return (
		<AppDrawer
			open
			onOpenChange={() => {}}
			entries={entries}
			prefs={initial}
			onPrefs={() => {}}
			rows={7}
			actions={actionsMock()}
		/>
	);
}
const imgs = () =>
	[...document.querySelectorAll<HTMLImageElement>("img.ai-img")].map((el) =>
		el.getAttribute("src"),
	);

describe("the App Drawer: apps with an icon of their own (milestone AI)", () => {
	it("draws the picture of a service that has one and the globe for the rest", () => {
		render(<Icons />);
		// only same-origin URLs: nothing else is ever requested for an icon
		expect(imgs()).toEqual([WIKI_URL]);
		const wiki = icon("Wiki, Services");
		expect(
			within(wiki).getByRole("presentation", { hidden: true }),
		).toBeTruthy();
		expect(wiki.querySelector("img")?.getAttribute("alt")).toBe("");
		expect(icon("Grafana, Services").querySelector("img")).toBeNull();
		expect(icon("Grafana, Services").querySelector("svg.i")).not.toBeNull();
		// the label is still the accessible name
		expect(wiki.getAttribute("aria-label")).toBe("Wiki, Services");
	});

	it("falls back to the globe when the picture does not load", () => {
		render(<Icons />);
		const wiki = icon("Wiki, Services");
		fireEvent.error(wiki.querySelector("img") as HTMLImageElement);
		expect(wiki.querySelector("img")).toBeNull();
		expect(wiki.querySelector("svg.i")).not.toBeNull();
	});

	it("an explicit built-in choice of the owner shows that glyph, not the picture", () => {
		const prefs = defaultDesktopPrefs();
		render(
			<Icons
				initial={{
					...prefs,
					overrides: {
						"svc:aaaaaaaaaaaa": { icon: { kind: "builtin", name: "database" } },
					},
				}}
			/>,
		);
		expect(imgs()).toEqual([]);
		expect(icon("Wiki, Services").querySelector("svg.i")).not.toBeNull();
	});

	it("a routed custom app (My apps) gets the picture of its route", () => {
		const routed: DesktopApp = { ...ROUTED, icon: { kind: "favicon" } };
		render(<Icons services={[NAS_SERVICE]} custom={[routed]} />);
		expect(imgs()).toEqual([NAS_URL]);
		expect(icon("Home NAS, My apps").querySelector("img")).not.toBeNull();
	});

	it("a custom app with a stored globe keeps the globe (it is a choice now)", () => {
		render(<Icons services={[NAS_SERVICE]} custom={[ROUTED]} />);
		expect(imgs()).toEqual([]);
		expect(icon("Home NAS, My apps").querySelector("svg.i")).not.toBeNull();
	});

	it("a plain link keeps the globe", () => {
		render(<Icons custom={[{ ...DOCS, icon: { kind: "favicon" } }]} />);
		expect(icon("Docs, My apps").querySelector("img")).toBeNull();
	});

	it("has no accessibility violations with pictures in the grid", async () => {
		render(<Icons services={[...withIcons, NAS_SERVICE]} custom={[ROUTED]} />);
		expect(
			(await axe(screen.getByRole("dialog", { name: "App Drawer" })))
				.violations,
		).toEqual([]);
	});
});

describe("closing the App Drawer by its background", () => {
	const closes = (spy: ReturnType<typeof vi.fn>) =>
		spy.mock.calls.filter(([open]) => open === false).length;

	it("a click on the empty grid closes it", async () => {
		const onOpen = vi.fn();
		render(<Harness actions={actionsMock()} onOpenChangeSeen={onOpen} />);
		await userEvent.click(screen.getByTestId("drawer-grid"));
		expect(onOpen).toHaveBeenCalledWith(false);
		expect(screen.getByText("closed")).toBeTruthy();
	});

	it("an app starts and closes it once; the click on the icon does not close it twice", async () => {
		const actions = actionsMock();
		const onOpen = vi.fn();
		render(<Harness actions={actions} onOpenChangeSeen={onOpen} />);
		await userEvent.click(icon("Wiki, Services"));
		expect(actions.launch).toHaveBeenCalledOnce();
		expect(closes(onOpen)).toBe(1);
	});

	it("a text selection that starts in the search field and ends on the grid does not close it", () => {
		const onOpen = vi.fn();
		render(<Harness actions={actionsMock()} onOpenChangeSeen={onOpen} />);
		// the press starts in the field; the browser fires the click on the common ancestor, which the grid stands in for
		fireEvent.pointerDown(
			screen.getByRole("searchbox", { name: "Search apps" }),
		);
		fireEvent.click(screen.getByTestId("drawer-grid"));
		expect(onOpen).not.toHaveBeenCalled();
		expect(screen.queryByText("closed")).toBeNull();
	});

	it("with an icon's menu open, a click on the grid closes only the menu", async () => {
		const onOpen = vi.fn();
		render(<Harness actions={actionsMock()} onOpenChangeSeen={onOpen} />);
		openMenu("Wiki, Services");
		await screen.findByRole("menuitem", { name: "Pin to Dock" });
		// fireEvent skips the pointer-events check that userEvent applies, which Radix's modal menu would trip in jsdom.
		// Whether a browser hands this click to the grid while the menu is open is not verified here.
		fireEvent.pointerDown(screen.getByTestId("drawer-grid"));
		fireEvent.click(screen.getByTestId("drawer-grid"));
		await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
		expect(onOpen).not.toHaveBeenCalledWith(false);
		expect(screen.queryByText("closed")).toBeNull();
	});

	it("a click on an open folder's panel or on 'Show hidden apps' does not close it", async () => {
		const user = userEvent.setup();
		const onOpen = vi.fn();
		render(<Harness actions={actionsMock()} onOpenChangeSeen={onOpen} />);
		await user.click(screen.getByRole("button", { name: /New folder/ }));
		await user.click(
			await screen.findByRole("group", { name: "Folder New folder" }),
		);
		openMenu("Wiki, Services");
		await user.click(await screen.findByRole("menuitem", { name: "Hide" }));
		await user.click(
			screen.getByRole("button", { name: /Show hidden apps \(1\)/ }),
		);
		expect(onOpen).not.toHaveBeenCalled();
		expect(screen.queryByText("closed")).toBeNull();
	});

	it("a click in the search field does not close it", async () => {
		const onOpen = vi.fn();
		render(<Harness actions={actionsMock()} onOpenChangeSeen={onOpen} />);
		await userEvent.click(
			screen.getByRole("searchbox", { name: "Search apps" }),
		);
		expect(onOpen).not.toHaveBeenCalled();
	});

	it("a menu item that keeps the Drawer open does not close it", async () => {
		const user = userEvent.setup();
		const onOpen = vi.fn();
		render(<Harness actions={actionsMock()} onOpenChangeSeen={onOpen} />);
		openMenu("Wiki, Services");
		await user.click(
			await screen.findByRole("menuitem", { name: "Pin to Dock" }),
		);
		expect(closes(onOpen)).toBe(0);
		expect(screen.queryByText("closed")).toBeNull();
	});
});

describe("the App Drawer: the Recent row", () => {
	const ref = (r: string) => r as AppRef;
	const recentNames = () =>
		within(screen.getByRole("region", { name: "Recent" }))
			.getAllByRole("button")
			.filter((b) => b.hasAttribute("data-dw-item"))
			.map((b) => b.getAttribute("aria-label"));

	it("shows the apps used last that are not open, above the groups", () => {
		render(
			<Harness
				actions={actionsMock()}
				recents={[
					ref("builtin:docker"),
					ref("builtin:machines"),
					ref("builtin:home"),
				]}
				openRefs={[ref("builtin:machines")]}
			/>,
		);
		expect(screen.getByRole("heading", { name: "Recent" })).toBeTruthy();
		expect(recentNames()).toEqual(["Docker, neod", "Overview, neod"]);
		// above the groups: the first icon of the grid is the first recent one
		expect(names().slice(0, 2)).toEqual(["Docker, neod", "Overview, neod"]);
		// the apps stay where they are in their groups
		expect(names()).toContain("Machines, neod");
	});

	it("is not there without recents, and not for apps that are open or unknown", () => {
		const { unmount } = render(<Harness actions={actionsMock()} />);
		expect(screen.queryByRole("region", { name: "Recent" })).toBeNull();
		unmount();
		render(
			<Harness
				actions={actionsMock()}
				recents={[ref("builtin:docker"), ref("svc:gone00000000")]}
				openRefs={[ref("builtin:docker")]}
			/>,
		);
		expect(screen.queryByRole("region", { name: "Recent" })).toBeNull();
	});

	it("is not shown while searching", async () => {
		render(
			<Harness actions={actionsMock()} recents={[ref("builtin:docker")]} />,
		);
		expect(screen.getByRole("region", { name: "Recent" })).toBeTruthy();
		await userEvent.type(
			screen.getByRole("searchbox", { name: "Search apps" }),
			"mach",
		);
		expect(screen.queryByRole("region", { name: "Recent" })).toBeNull();
	});

	it("a click on a recent app starts it and closes the Drawer", async () => {
		const actions = actionsMock();
		render(<Harness actions={actions} recents={[ref("builtin:docker")]} />);
		await userEvent.click(
			within(screen.getByRole("region", { name: "Recent" })).getByRole(
				"button",
				{
					name: "Docker, neod",
				},
			),
		);
		expect(actions.launch).toHaveBeenCalledTimes(1);
		expect(actions.launch.mock.calls[0]?.[0].ref).toBe("builtin:docker");
		expect(screen.getByText("closed")).toBeTruthy();
	});
});
