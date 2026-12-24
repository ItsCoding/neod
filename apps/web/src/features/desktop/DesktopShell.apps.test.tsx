import {
	type AppRef,
	type DesktopApp,
	type DesktopPrefs,
	type DesktopSources,
	defaultDesktopPrefs,
	type ServiceApp,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { ThemeProvider } from "@/lib/theme";
import { appsFor } from "./builtin-apps";
import { DesktopShell } from "./DesktopShell";
import { resetFrames } from "./frames";
import { testController } from "./test-utils";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	open: vi.fn(),
	probe: vi.fn(),
	remove: vi.fn(),
	totp: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		desktop: {
			services: {
				list: { query: mocks.list },
				open: { mutate: mocks.open },
				probe: { mutate: mocks.probe },
			},
			apps: { delete: { mutate: mocks.remove } },
		},
	},
}));

const svc = (over: Partial<ServiceApp> = {}): ServiceApp => ({
	routeId: "aaaaaaaaaaaa",
	label: "wiki",
	title: "Wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth: "neo",
	frame: "ok",
	checkedAt: null,
	...over,
});
const WIKI = svc();
const NAS_ROUTE = svc({
	routeId: "cccccccccccc",
	label: "nas",
	title: "nas",
	origin: "https://nas.lab.example.test",
	owner: { kind: "app", name: "nas" },
});
const custom = (over: Partial<DesktopApp> = {}): DesktopApp => ({
	id: "dddddddddddd",
	title: "Docs",
	url: "https://example.org/docs",
	icon: { kind: "builtin", name: "book-open" },
	route: null,
	createdAt: 1,
	updatedAt: 1,
	...over,
});
const ROUTED = custom({
	id: "eeeeeeeeeeee",
	title: "Home NAS",
	url: "http://192.168.1.50:8123",
	route: {
		routeId: NAS_ROUTE.routeId,
		label: "nas",
		origin: NAS_ROUTE.origin,
		auth: "neo",
		access: { kind: "any" },
		tlsInsecure: false,
		ip: "192.168.1.50",
		port: 8123,
		scheme: "http",
		disabled: null,
	},
});
const SOURCES: DesktopSources = {
	publicNames: [
		{
			id: "pub-1",
			stack: "media",
			hostname: "media.example.test",
			url: "https://media.example.test",
			service: "web",
			enabled: true,
			access: "public",
		},
	],
	direct: [],
	candidates: [],
};

const apps = appsFor(["desktop", "desktop.services", "machines", "docker"]);
const URL_BASE = {
	zone: "lab.example.test",
	panelOrigins: ["https://neo.lab.example.test"],
};
const LOADED = { services: true, sources: true, custom: true };

const prefsWith = (patch: (p: DesktopPrefs) => void): DesktopPrefs => {
	const p = defaultDesktopPrefs();
	patch(p);
	return p;
};

function renderShell(
	props: Partial<Parameters<typeof DesktopShell>[0]> = {},
	{ pins }: { pins?: string[] } = {},
) {
	const onPrefsChange = vi.fn();
	const controller = testController({ pins: pins ?? [], onPrefsChange });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ThemeProvider>
				<ToastProvider>
					<ConfirmProvider>
						<DesktopShell
							apps={apps}
							services={[WIKI, NAS_ROUTE]}
							customApps={[custom(), ROUTED]}
							sources={SOURCES}
							loaded={LOADED}
							urlBase={URL_BASE}
							onPrefsChange={onPrefsChange}
							{...props}
							controller={controller}
						/>
					</ConfirmProvider>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
	return { controller, onPrefsChange };
}
const windows = (c: ReturnType<typeof testController>) =>
	Object.values(c.store.getState().windows);
const dockNames = () =>
	within(screen.getByRole("toolbar", { name: "Dock" }))
		.getAllByRole("button")
		.map((b) => b.getAttribute("aria-label"));
const launcher = () =>
	fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });

beforeEach(() => {
	resetFrames();
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.features.mockResolvedValue(["desktop", "desktop.services", "gateway"]);
	mocks.totp.mockResolvedValue({ enabled: false });
	mocks.list.mockResolvedValue([WIKI]);
	mocks.open.mockResolvedValue({
		url: "https://wiki.lab.example.test/.well-known/neo-desktop/enter?t=x&next=%2F",
		expiresAt: 1,
	});
	mocks.probe.mockResolvedValue({});
	mocks.remove.mockResolvedValue({ ok: true });
	vi.spyOn(window, "open").mockReturnValue(null);
});

describe("the launcher and the registry", () => {
	it("lists built-in apps, routes, detected links and custom apps in their groups; a routed app shows once", async () => {
		renderShell();
		launcher();
		const dialog = await screen.findByRole("dialog");
		for (const group of ["Apps", "Services", "Links", "My apps"])
			expect(within(dialog).getByText(group)).toBeTruthy();
		expect(within(dialog).getByText("Docs")).toBeTruthy();
		expect(within(dialog).getByText("Home NAS")).toBeTruthy();
		expect(within(dialog).getByText("media.example.test")).toBeTruthy();
		// the route of the routed app is that app, not a second "nas"
		expect(within(dialog).queryByText("nas")).toBeNull();
	});

	it("a custom external app opens in a real tab: no window, no frame", async () => {
		const { controller } = renderShell();
		launcher();
		const dialog = await screen.findByRole("dialog");
		fireEvent.click(within(dialog).getByText("Docs"));
		expect(window.open).toHaveBeenCalledWith(
			"https://example.org/docs",
			"_blank",
			"noopener,noreferrer",
		);
		expect(windows(controller)).toHaveLength(0);
		expect(document.querySelector("iframe")).toBeNull();
	});

	it("a routed app opens its route in a window, titled with the app's name", async () => {
		const { controller } = renderShell();
		launcher();
		const dialog = await screen.findByRole("dialog");
		fireEvent.click(within(dialog).getByText("Home NAS"));
		expect(windows(controller)[0]).toMatchObject({
			app: "service",
			key: "svc:cccccccccccc",
			svc: "cccccccccccc",
			title: "Home NAS",
		});
	});

	it("a stored address that is hostile now is refused when it is opened, with a plain sentence", async () => {
		const { controller } = renderShell({
			customApps: [
				custom({
					id: "aaaaaaaaaaa1",
					title: "Evil",
					url: "javascript:alert(1)",
				}),
				custom({
					id: "aaaaaaaaaaa2",
					title: "Meta",
					url: "http://169.254.169.254/latest",
				}),
				custom({
					id: "aaaaaaaaaaa3",
					title: "Neo",
					url: "https://neo.lab.example.test/",
				}),
			],
		});
		for (const title of ["Evil", "Meta", "Neo"]) {
			launcher();
			const dialog = await screen.findByRole("dialog");
			fireEvent.click(within(dialog).getByText(title));
		}
		expect(window.open).not.toHaveBeenCalled();
		expect(windows(controller)).toHaveLength(0);
		expect(await screen.findByText("That is neod itself.")).toBeTruthy();
	});

	it("what the owner hid is not offered; a rename shows", async () => {
		renderShell({
			serverPrefs: prefsWith((p) => {
				p.overrides = {
					"svc:aaaaaaaaaaaa": { hidden: true },
					"builtin:docker": { title: "Containers" },
				} as never;
			}),
		});
		launcher();
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByText("Wiki")).toBeNull();
		expect(within(dialog).getAllByText("Containers").length).toBeGreaterThan(0);
		expect(within(dialog).queryByText("Docker")).toBeNull();
	});
});

describe("the Dock", () => {
	it("a pinned route and a pinned custom app have an Dock entry of their own, a pinned link opens a tab", async () => {
		const { controller } = renderShell({
			serverPrefs: prefsWith((p) => {
				p.placement.dock = [
					"builtin:machines",
					"svc:aaaaaaaaaaaa",
					"app:eeeeeeeeeeee",
					"app:dddddddddddd",
					"pub:pub-1",
				] as AppRef[];
			}),
		});
		expect(dockNames()).toEqual([
			"Machines",
			"Wiki",
			"Home NAS",
			"Docs",
			"media.example.test",
			"App Drawer",
			"Search",
			"All desktops",
		]);
		fireEvent.click(
			within(screen.getByRole("toolbar", { name: "Dock" })).getByRole(
				"button",
				{ name: "Wiki" },
			),
		);
		expect(windows(controller)[0]).toMatchObject({ key: "svc:aaaaaaaaaaaa" });
		// its window belongs to its own entry: running, and no generic "Web apps" icon appears
		expect(
			within(screen.getByRole("toolbar", { name: "Dock" })).getByRole(
				"button",
				{ name: "Wiki" },
			).className,
		).toContain("run");
		expect(screen.queryByRole("button", { name: "Web apps" })).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "Docs" }));
		expect(window.open).toHaveBeenLastCalledWith(
			"https://example.org/docs",
			"_blank",
			"noopener,noreferrer",
		);
		fireEvent.click(screen.getByRole("button", { name: "media.example.test" }));
		expect(window.open).toHaveBeenLastCalledWith(
			"https://media.example.test",
			"_blank",
			"noopener,noreferrer",
		);
		fireEvent.click(screen.getByRole("button", { name: "Home NAS" }));
		expect(windows(controller).map((w) => w.key)).toEqual([
			"svc:aaaaaaaaaaaa",
			"svc:cccccccccccc",
		]);
	});

	it("without the services feature a pinned link app still has its Dock entry and opens a tab", () => {
		renderShell({
			apps: appsFor(["desktop", "machines"]),
			services: undefined,
			customApps: [custom()],
			sources: undefined,
			serverPrefs: prefsWith((p) => {
				p.placement.dock = ["app:dddddddddddd"] as AppRef[];
			}),
		});
		expect(dockNames()).toEqual([
			"Docs",
			"App Drawer",
			"Search",
			"All desktops",
		]);
		fireEvent.click(screen.getByRole("button", { name: "Docs" }));
		expect(window.open).toHaveBeenLastCalledWith(
			"https://example.org/docs",
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("a service window that is not pinned has its own Dock entry, titled with the app (no 'Web apps' icon)", () => {
		const { controller } = renderShell({
			serverPrefs: prefsWith((p) => {
				p.placement.dock = ["builtin:machines"] as AppRef[];
			}),
		});
		launcher();
		fireEvent.click(within(screen.getByRole("dialog")).getByText("Wiki"));
		expect(windows(controller)).toHaveLength(1);
		expect(dockNames()).toContain("Wiki");
		expect(dockNames()).not.toContain("Web apps");
	});

	it("two web apps are two Dock entries; Keep in Dock pins one by its route, Quit closes only its window", async () => {
		const { controller, onPrefsChange } = renderShell({
			serverPrefs: prefsWith((p) => {
				p.placement.dock = ["builtin:machines"] as AppRef[];
			}),
		});
		launcher();
		fireEvent.click(within(screen.getByRole("dialog")).getByText("Wiki"));
		launcher();
		fireEvent.click(within(screen.getByRole("dialog")).getByText("Home NAS"));
		expect(windows(controller)).toHaveLength(2);
		expect(dockNames()).toEqual([
			"Machines",
			"Wiki",
			"Home NAS",
			"App Drawer",
			"Search",
			"All desktops",
		]);
		const dock = () => within(screen.getByRole("toolbar", { name: "Dock" }));
		fireEvent.contextMenu(dock().getByRole("button", { name: "Wiki" }));
		let menu = await screen.findByRole("menu");
		fireEvent.click(within(menu).getByText("Keep in Dock"));
		expect(controller.pins.get()).toContain("svc:aaaaaaaaaaaa");
		expect(onPrefsChange).toHaveBeenCalled();
		// it keeps its slot after Machines, still running, and the other stays an unpinned entry after it
		await vi.waitFor(() =>
			expect(dockNames()).toEqual([
				"Machines",
				"Wiki",
				"Home NAS",
				"App Drawer",
				"Search",
				"All desktops",
			]),
		);
		fireEvent.contextMenu(dock().getByRole("button", { name: "Home NAS" }));
		menu = await screen.findByRole("menu");
		expect(within(menu).getByText("Keep in Dock")).toBeTruthy();
		fireEvent.click(within(menu).getByText("Quit"));
		await vi.waitFor(() =>
			expect(windows(controller).map((w) => w.key)).toEqual([
				"svc:aaaaaaaaaaaa",
			]),
		);
		expect(dockNames()).not.toContain("Home NAS");
		expect(dock().getByRole("button", { name: "Wiki" }).className).toContain(
			"run",
		);
	});

	it("pinning from the Dock's menu saves refs to the server's list; unpinning takes it off", async () => {
		const user = userEvent.setup();
		const { controller, onPrefsChange } = renderShell({
			serverPrefs: prefsWith((p) => {
				p.placement.dock = ["builtin:machines"] as AppRef[];
			}),
		});
		fireEvent.contextMenu(screen.getByRole("button", { name: "Machines" }));
		await user.click(
			await screen.findByRole("menuitem", { name: "Remove from Dock" }),
		);
		expect(controller.pins.get()).toEqual([]);
		const sent = onPrefsChange.mock.calls.at(-1)?.[0] as DesktopPrefs;
		expect(sent.placement.dock).toEqual([]);
	});

	it("the Dock follows the server: a pin made in another browser appears here", () => {
		const first = prefsWith((p) => {
			p.placement.dock = ["builtin:machines"] as AppRef[];
		});
		const { controller } = renderShell({ serverPrefs: first });
		expect(controller.pins.get()).toEqual(["builtin:machines"]);
		expect(dockNames()).toEqual([
			"Machines",
			"App Drawer",
			"Search",
			"All desktops",
		]);
	});

	it("'Add app…' is in the Dock menu", async () => {
		const user = userEvent.setup();
		renderShell({
			serverPrefs: prefsWith((p) => {
				p.placement.dock = ["builtin:machines"] as AppRef[];
			}),
		});
		fireEvent.contextMenu(screen.getByRole("button", { name: "Machines" }));
		await user.click(await screen.findByRole("menuitem", { name: "Add app…" }));
		expect(await screen.findByRole("dialog", { name: "Add app" })).toBeTruthy();
	});
});

describe("dangling refs", () => {
	const stale = prefsWith((p) => {
		p.placement.dock = [
			"builtin:machines",
			"builtin:files",
			"svc:zzzzzzzzzzzz",
			"app:xxxxxxxxxxxx",
			"app:dddddddddddd",
		] as AppRef[];
		p.placement.desktop = [
			{ ref: "svc:zzzzzzzzzzzz" as AppRef, col: 0, row: 0 },
		];
	});

	it("once the lists have answered, refs they do not know are dropped from the server's arrangement", async () => {
		const { controller, onPrefsChange } = renderShell({ serverPrefs: stale });
		await vi.waitFor(() => expect(onPrefsChange).toHaveBeenCalled());
		const sent = onPrefsChange.mock.calls.at(-1)?.[0] as DesktopPrefs;
		// built-in refs stay (the feature may be off here), known apps stay
		expect(sent.placement.dock).toEqual([
			"builtin:machines",
			"builtin:files",
			"app:dddddddddddd",
		]);
		expect(sent.placement.desktop).toEqual([]);
		expect(controller.pins.get()).toEqual(sent.placement.dock);
	});

	it("nothing is dropped while a list is still unknown", async () => {
		const { onPrefsChange } = renderShell({
			serverPrefs: stale,
			loaded: { services: false, sources: false, custom: false },
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(onPrefsChange).not.toHaveBeenCalled();
	});

	it("nothing is dropped from the browser's mirror before the server's preferences are in", async () => {
		const { onPrefsChange } = renderShell({ serverPrefs: undefined });
		await new Promise((r) => setTimeout(r, 30));
		expect(onPrefsChange).not.toHaveBeenCalled();
	});
});

describe("the App Drawer in the shell", () => {
	it("opens from the Dock button and from Alt+Shift+A, and lists the apps", async () => {
		renderShell();
		fireEvent.click(screen.getByRole("button", { name: "App Drawer" }));
		expect(
			await screen.findByRole("dialog", { name: "App Drawer" }),
		).toBeTruthy();
		fireEvent.keyDown(document.activeElement ?? document.body, {
			key: "Escape",
		});
		await vi.waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "App Drawer" })).toBeNull(),
		);
		fireEvent.keyDown(document.body, {
			key: "A",
			code: "KeyA",
			altKey: true,
			shiftKey: true,
		});
		const drawer = await screen.findByRole("dialog", { name: "App Drawer" });
		expect(
			within(drawer).getByRole("button", { name: "Docs, My apps" }),
		).toBeTruthy();
		expect(
			within(drawer).getByRole("button", { name: "Wiki, Services" }),
		).toBeTruthy();
		expect(
			within(drawer).getByRole("button", { name: "media.example.test, Links" }),
		).toBeTruthy();
	});

	it("pinning from an icon's menu puts the app in the Dock at once and saves it", async () => {
		const user = userEvent.setup();
		const { controller, onPrefsChange } = renderShell({
			serverPrefs: prefsWith((p) => {
				p.placement.dock = ["builtin:machines"] as AppRef[];
			}),
		});
		fireEvent.click(screen.getByRole("button", { name: "App Drawer" }));
		const drawer = await screen.findByRole("dialog", { name: "App Drawer" });
		fireEvent.contextMenu(
			within(drawer).getByRole("button", { name: "Docs, My apps" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Pin to Dock" }),
		);
		expect(controller.pins.get()).toEqual([
			"builtin:machines",
			"app:dddddddddddd",
		]);
		const sent = onPrefsChange.mock.calls.at(-1)?.[0] as DesktopPrefs;
		expect(sent.placement.dock).toEqual([
			"builtin:machines",
			"app:dddddddddddd",
		]);
	});

	it("'Add to desktop' puts an icon on the desktop, which starts the app on a double-click", async () => {
		const user = userEvent.setup();
		renderShell();
		fireEvent.click(screen.getByRole("button", { name: "App Drawer" }));
		const drawer = await screen.findByRole("dialog", { name: "App Drawer" });
		fireEvent.contextMenu(
			within(drawer).getByRole("button", { name: "Docs, My apps" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Add to desktop" }),
		);
		fireEvent.keyDown(document.activeElement ?? document.body, {
			key: "Escape",
		});
		const icon = await screen.findByRole("button", {
			name: "Docs, on the desktop",
		});
		fireEvent.doubleClick(icon);
		expect(window.open).toHaveBeenCalledWith(
			"https://example.org/docs",
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("rename and icon of a detected app are an override in the preferences", async () => {
		const user = userEvent.setup();
		const { onPrefsChange } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "App Drawer" }));
		const drawer = await screen.findByRole("dialog", { name: "App Drawer" });
		fireEvent.contextMenu(
			within(drawer).getByRole("button", { name: "Wiki, Services" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Rename or change icon…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Customize Wiki",
		});
		const name = within(dialog).getByLabelText("Name");
		await user.clear(name);
		await user.type(name, "Team wiki");
		await user.click(within(dialog).getByRole("button", { name: "server" }));
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		const sent = onPrefsChange.mock.calls.at(-1)?.[0] as DesktopPrefs;
		expect(sent.overrides["svc:aaaaaaaaaaaa" as AppRef]).toEqual({
			title: "Team wiki",
			icon: { kind: "builtin", name: "server" },
		});
	});

	it("deleting a custom app asks first, calls the server and takes its pins away", async () => {
		const user = userEvent.setup();
		const { onPrefsChange } = renderShell({
			serverPrefs: prefsWith((p) => {
				p.placement.dock = ["builtin:machines", "app:eeeeeeeeeeee"] as AppRef[];
			}),
		});
		fireEvent.click(screen.getByRole("button", { name: "App Drawer" }));
		const drawer = await screen.findByRole("dialog", { name: "App Drawer" });
		fireEvent.contextMenu(
			within(drawer).getByRole("button", { name: "Home NAS, My apps" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
		const confirm = await screen.findByRole("dialog", {
			name: "Delete Home NAS?",
		});
		expect(within(confirm).getByText(/removes its address nas/)).toBeTruthy();
		expect(mocks.remove).not.toHaveBeenCalled();
		await user.click(
			within(confirm).getByRole("button", { name: "Delete shortcut" }),
		);
		await vi.waitFor(() =>
			expect(mocks.remove).toHaveBeenCalledWith({ id: "eeeeeeeeeeee" }),
		);
		const sent = onPrefsChange.mock.calls.at(-1)?.[0] as DesktopPrefs;
		expect(sent.placement.dock).toEqual(["builtin:machines"]);
	});

	it("a failed delete leaves the arrangement alone and says so", async () => {
		const user = userEvent.setup();
		mocks.remove.mockRejectedValue(new Error("caddy is away"));
		const { onPrefsChange } = renderShell();
		fireEvent.click(screen.getByRole("button", { name: "App Drawer" }));
		const drawer = await screen.findByRole("dialog", { name: "App Drawer" });
		fireEvent.contextMenu(
			within(drawer).getByRole("button", { name: "Docs, My apps" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
		await user.click(
			within(
				await screen.findByRole("dialog", { name: "Delete Docs?" }),
			).getByRole("button", { name: "Delete shortcut" }),
		);
		expect(await screen.findByText("caddy is away")).toBeTruthy();
		expect(onPrefsChange).not.toHaveBeenCalled();
	});
});

describe("Files windows", () => {
	const filesApps = appsFor(["desktop", "terminal"]);
	const filesWindows = (c: ReturnType<typeof testController>) =>
		windows(c).filter((win) => win.app === "files");

	it("launching Files twice from the Dock gives two Files windows, and the Dock menu lists both", async () => {
		const { controller } = renderShell(
			{ apps: filesApps, customApps: [], services: [] },
			{ pins: ["builtin:files"] },
		);
		const button = () =>
			within(screen.getByRole("toolbar", { name: "Dock" })).getByRole(
				"button",
				{ name: "Files" },
			);
		fireEvent.click(button());
		fireEvent.click(button());
		const open = filesWindows(controller);
		expect(open).toHaveLength(2);
		expect(new Set(open.map((win) => win.key)).size).toBe(2);
		for (const win of open) expect(win.key).toMatch(/^files:[a-z0-9]+$/);
		// one Dock icon for both
		expect(dockNames().filter((name) => name === "Files")).toHaveLength(1);
		fireEvent.contextMenu(button());
		expect(
			await screen.findByRole("menuitem", { name: "New window" }),
		).toBeTruthy();
	});

	it("launching Files from the launcher opens a new window each time", async () => {
		const { controller } = renderShell({
			apps: filesApps,
			customApps: [],
			services: [],
		});
		for (let n = 1; n <= 2; n++) {
			launcher();
			const dialog = await screen.findByRole("dialog");
			fireEvent.click(within(dialog).getAllByText("Files")[0] as HTMLElement);
			expect(filesWindows(controller)).toHaveLength(n);
		}
	});
});
