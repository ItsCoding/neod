import {
	APP_IDS,
	type AppId,
	type DesktopPrefs,
	defaultDesktopPrefs,
	type Level,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { announceSignedOut } from "@/lib/signed-out";
import { mockViewport } from "@/test/media";
import { renderApp } from "@/test/render-app";

const mocks = vi.hoisted(() => ({
	me: vi.fn(),
	features: vi.fn(),
	hostInfo: vi.fn(),
	health: vi.fn(),
	attention: vi.fn(),
	prefsGet: vi.fn(),
	prefsSet: vi.fn(),
	appsList: vi.fn(),
	sourcesList: vi.fn(),
	accessMine: vi.fn(),
	ping: vi.fn(),
	status: vi.fn(),
	login: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: {
			me: { query: mocks.me },
			ping: { query: mocks.ping },
			status: { query: mocks.status },
			login: { mutate: mocks.login },
		},
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		health: { get: { query: mocks.health } },
		metrics: {
			live: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
			history: { query: vi.fn().mockResolvedValue([]) },
		},
		attention: {
			list: { query: mocks.attention },
			watch: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
		},
		terminal: { events: { subscribe: () => ({ unsubscribe: () => {} }) } },
		drop: {
			me: { mutate: () => Promise.resolve({ id: "d1", name: "Mac" }) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		desktop: {
			prefs: {
				get: { query: mocks.prefsGet },
				set: { mutate: mocks.prefsSet },
			},
			apps: { list: { query: mocks.appsList } },
			sources: { list: { query: mocks.sourcesList } },
		},
		access: { mine: { query: mocks.accessMine } },
	},
}));

// A window's page is tested in WindowRouterHost.test.tsx; here the window only has to exist.
// A typed draft is unsaved work: it sets the window's close guard, as the compose editor does.
vi.mock("./RouterWindow", async () => {
	const { useState } = await import("react");
	const { useWindowCloseGuard } = await import("@/lib/window");
	return {
		default: function RouterWindow({ href }: { href: string }) {
			const [draft, setDraft] = useState("");
			useWindowCloseGuard(draft ? "Unsaved changes" : null);
			return (
				<>
					<p>page at {href}</p>
					<input
						aria-label={`draft of ${href}`}
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
					/>
				</>
			);
		},
	};
});

// The phone shell is tested in features/native; here only that the route renders it, with the deep link.
vi.mock("@/features/native/PhoneShell", () => ({
	default: ({
		apps,
		initialOpen,
		onPrefsChange,
		serverPrefs,
	}: {
		apps?: { id: string }[];
		initialOpen: string | null;
		onPrefsChange?: (next: DesktopPrefs) => void;
		serverPrefs?: DesktopPrefs;
	}) => (
		<div
			data-testid="phone-shell"
			data-open={initialOpen ?? ""}
			data-apps={(apps ?? []).map((app) => app.id).join(",")}
		>
			{/* a phone's Dock edit: the shell hands the change on only when the route gave it a way to */}
			<button
				type="button"
				onClick={() =>
					onPrefsChange?.({
						...(serverPrefs ?? defaultDesktopPrefs()),
						accent: "pink",
					})
				}
			>
				phone dock edit
			</button>
		</div>
	),
}));

const FEATURES = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
	"desktop",
];

/** `access.mine` for a network, with what each app allows from it: everything full unless `over` says otherwise. */
function mine(
	over: Partial<Record<AppId, Level>>,
	network: "lan" | "tailscale" | "internet" = "tailscale",
) {
	return {
		network,
		ip: network === "lan" ? "192.168.1.5" : "100.101.102.103",
		levels: {
			...Object.fromEntries(APP_IDS.map((app) => [app, "full"])),
			...over,
		},
		totpEnrolled: true,
		unlocks: [],
	};
}

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	localStorage.clear();
	mocks.me.mockResolvedValue({ csrfToken: "csrf" });
	mocks.features.mockResolvedValue(FEATURES);
	mocks.hostInfo.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian 13",
		timeZone: "UTC",
	});
	mocks.health.mockResolvedValue({ ok: true, version: "0.0.1" });
	mocks.attention.mockResolvedValue([]);
	mocks.prefsGet.mockResolvedValue(defaultDesktopPrefs());
	mocks.prefsSet.mockImplementation(async (next: unknown) => next);
	mocks.appsList.mockResolvedValue([]);
	mocks.accessMine.mockResolvedValue(mine({}));
	mocks.ping.mockResolvedValue({ idleMinutes: 10, expiresAt: 0 });
	mocks.status.mockResolvedValue({ needsSetup: false });
	mocks.sourcesList.mockResolvedValue({
		publicNames: [],
		direct: [],
		candidates: [],
	});
	mockViewport(true);
});

const dock = () => screen.findByRole("toolbar", { name: "Dock" });

describe("the /desktop route", () => {
	it("shows the built-in apps of this host's features in the Dock, and the Overview that opened as the start app", async () => {
		renderApp("/desktop");
		await screen.findByText("page at /home");
		const bar = await dock();
		const names = within(bar)
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toEqual([
			"Machines",
			"Docker",
			"App Store",
			"Terminal",
			"Settings",
			"Overview",
			"App Drawer",
			"Search",
			"All desktops",
		]);
	});

	it("leaves out the apps of features that are off", async () => {
		mocks.features.mockResolvedValue(["home", "machines", "desktop"]);
		renderApp("/desktop");
		await screen.findByText("page at /home");
		const names = within(await dock())
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toEqual([
			"Machines",
			"Overview",
			"App Drawer",
			"Search",
			"All desktops",
		]);
	});

	it("opens the app's start page in a window from the Dock", async () => {
		const user = userEvent.setup();
		renderApp("/desktop");
		await user.click(
			within(await dock()).getByRole("button", { name: "Terminal" }),
		);
		const win = await screen.findByRole("region", { name: "Terminal" });
		expect(
			await within(win).findByText("page at /terminal/sessions"),
		).toBeTruthy();
	});

	it("a deep link opens the window of that page, and the address bar is that page's", async () => {
		const router = renderApp("/desktop?open=/machines/web01/console");
		const win = await screen.findByRole("region", { name: "Machines — web01" });
		expect(
			await within(win).findByText("page at /machines/web01/console"),
		).toBeTruthy();
		await waitFor(() =>
			expect(router.state.location.href).toBe("/machines/web01/console"),
		);
	});

	it("closing the last window sends the address back to /, and the shell stays as it is (a reload does not reopen the page)", async () => {
		const user = userEvent.setup();
		const router = renderApp("/machines");
		const win = await screen.findByRole("region", { name: "Machines" });
		await waitFor(() => expect(router.state.location.href).toBe("/machines"));
		await user.click(within(win).getByRole("button", { name: /Close/ }));
		await waitFor(() => expect(router.state.location.href).toBe("/"));
		await dock();
		expect(screen.queryAllByRole("region")).toHaveLength(0);
	});

	it("a deep link that is not a page is ignored: the start app opens, and the address bar says so", async () => {
		const router = renderApp("/desktop?open=https://evil.example/");
		await dock();
		await waitFor(() => expect(router.state.location.href).toBe("/home"));
		expect(screen.getAllByRole("region")).toHaveLength(1);
		expect(screen.getByRole("region", { name: "Overview" })).toBeTruthy();
		expect(screen.queryByText(/evil/)).toBeNull();
	});

	it("a protocol-relative deep link (//machines/x) is ignored", async () => {
		const router = renderApp("/desktop?open=%2F%2Fmachines%2Fweb01");
		await dock();
		await waitFor(() => expect(router.state.location.href).toBe("/home"));
		expect(screen.getAllByRole("region")).toHaveLength(1);
		expect(screen.getByRole("region", { name: "Overview" })).toBeTruthy();
	});

	it("a deep link to an app this host does not have is ignored", async () => {
		mocks.features.mockResolvedValue(["home", "machines", "desktop"]);
		renderApp("/desktop?open=/docker/blog");
		await dock();
		await screen.findByText("page at /home");
		expect(screen.queryByText("page at /docker/blog")).toBeNull();
		expect(screen.getAllByRole("region")).toHaveLength(1);
		expect(screen.getByRole("region", { name: "Overview" })).toBeTruthy();
	});

	it("without the desktop feature the shell still renders (the address bar follows its start app)", async () => {
		mocks.features.mockResolvedValue(["home", "machines"]);
		const router = renderApp("/desktop");
		await screen.findByText("page at /home");
		const names = within(await dock())
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toEqual([
			"Machines",
			"Overview",
			"App Drawer",
			"Search",
			"All desktops",
		]);
		await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
	});

	it("on a phone it renders the phone shell instead of the desktop", async () => {
		mockViewport(false);
		renderApp("/desktop");
		expect(await screen.findByTestId("phone-shell")).toBeTruthy();
		expect(screen.queryByRole("toolbar", { name: "Dock" })).toBeNull();
		expect(screen.queryByText("The desktop needs a larger screen")).toBeNull();
	});

	it("on a wide screen it renders the desktop, not the phone shell", async () => {
		renderApp("/desktop");
		await dock();
		expect(screen.queryByTestId("phone-shell")).toBeNull();
	});

	// final I-1: crossing 720 px (zoom, a half-screen window, docked devtools) must not unmount the windows and lose their state.
	it("crossing into phone width keeps the desktop and its windows, and offers a reload", async () => {
		const viewport = mockViewport(true);
		const user = userEvent.setup();
		renderApp("/desktop");
		const draft = await screen.findByLabelText("draft of /home");
		await user.type(draft, "half a compose file");
		expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();

		viewport.setDesktop(false);

		expect(
			await screen.findByText("Reload to switch to the phone layout"),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
		expect(screen.queryByTestId("phone-shell")).toBeNull();
		expect(screen.getByRole("toolbar", { name: "Dock" })).toBeTruthy();
		expect(
			(screen.getByLabelText("draft of /home") as HTMLInputElement).value,
		).toBe("half a compose file");
	});

	it("crossing back removes the hint", async () => {
		const viewport = mockViewport(true);
		renderApp("/desktop");
		await dock();
		viewport.setDesktop(false);
		await screen.findByText("Reload to switch to the phone layout");
		viewport.setDesktop(true);
		await waitFor(() =>
			expect(
				screen.queryByText("Reload to switch to the phone layout"),
			).toBeNull(),
		);
		expect(screen.getByRole("toolbar", { name: "Dock" })).toBeTruthy();
	});

	// final-review-2 m-1: Reload must not drop what a window would have asked about on close.
	describe("the hint's Reload", () => {
		const reload = vi.fn();
		beforeEach(() => {
			reload.mockReset();
			vi.stubGlobal("location", { ...window.location, reload });
		});
		afterEach(() => {
			vi.unstubAllGlobals();
		});

		it("reloads at once when no window has unsaved work", async () => {
			const viewport = mockViewport(true);
			const user = userEvent.setup();
			renderApp("/desktop");
			await dock();
			viewport.setDesktop(false);
			await user.click(await screen.findByRole("button", { name: "Reload" }));
			expect(reload).toHaveBeenCalledTimes(1);
			expect(screen.queryByRole("dialog")).toBeNull();
		});

		it("asks first when a window has unsaved work, and reloads only on confirm", async () => {
			const viewport = mockViewport(true);
			const user = userEvent.setup();
			renderApp("/desktop");
			await user.type(await screen.findByLabelText("draft of /home"), "x");
			viewport.setDesktop(false);
			await user.click(await screen.findByRole("button", { name: "Reload" }));
			const ask = await screen.findByRole("dialog");
			expect(reload).not.toHaveBeenCalled();
			await user.click(within(ask).getByRole("button", { name: /Keep open/ }));
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
			expect(reload).not.toHaveBeenCalled();
			expect(
				(screen.getByLabelText("draft of /home") as HTMLInputElement).value,
			).toBe("x");

			// Keeping the windows must not take the hint away (a toast removes itself shortly after its action was clicked).
			await new Promise((resolve) => setTimeout(resolve, 400));
			await user.click(screen.getByRole("button", { name: "Reload" }));
			await user.click(
				within(await screen.findByRole("dialog")).getByRole("button", {
					name: /Close anyway/,
				}),
			);
			await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
		});

		it("on the phone shell (no windows, no guards) reloads at once", async () => {
			const viewport = mockViewport(false);
			const user = userEvent.setup();
			renderApp("/desktop");
			await screen.findByTestId("phone-shell");
			viewport.setDesktop(true);
			await user.click(await screen.findByRole("button", { name: "Reload" }));
			expect(reload).toHaveBeenCalledTimes(1);
		});
	});

	// final-review-2 m-3: a touch device's rotation (7-8" tablet, unfolded foldable) is no reason to switch layouts.
	it("a touch device that crosses 720 px gets no hint, either way", async () => {
		const wide = mockViewport(true, { touch: true });
		renderApp("/desktop");
		await dock();
		wide.setDesktop(false);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByText(/Reload to switch/)).toBeNull();
		expect(screen.getByRole("toolbar", { name: "Dock" })).toBeTruthy();
		cleanup();

		const narrow = mockViewport(false, { touch: true });
		renderApp("/desktop");
		await screen.findByTestId("phone-shell");
		narrow.setDesktop(true);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByText(/Reload to switch/)).toBeNull();
		expect(screen.getByTestId("phone-shell")).toBeTruthy();
	});

	it("a device with a mouse (or any hover) still gets the hint", async () => {
		const viewport = mockViewport(true, { touch: false });
		renderApp("/desktop");
		await dock();
		viewport.setDesktop(false);
		expect(
			await screen.findByText("Reload to switch to the phone layout"),
		).toBeTruthy();
	});

	it("a phone that gets wide keeps the phone shell and offers the desktop layout", async () => {
		const viewport = mockViewport(false);
		renderApp("/desktop");
		await screen.findByTestId("phone-shell");
		viewport.setDesktop(true);
		expect(
			await screen.findByText("Reload to switch to the desktop layout"),
		).toBeTruthy();
		expect(screen.getByTestId("phone-shell")).toBeTruthy();
		expect(screen.queryByRole("toolbar", { name: "Dock" })).toBeNull();
	});

	it("the phone shell gets the deep link as its initial page", async () => {
		mockViewport(false);
		renderApp("/desktop?open=/machines");
		expect(
			(await screen.findByTestId("phone-shell")).getAttribute("data-open"),
		).toBe("/machines");
	});

	it("the phone shell works without the desktop feature too", async () => {
		mockViewport(false);
		mocks.features.mockResolvedValue(["home", "machines"]);
		renderApp("/desktop");
		expect(await screen.findByTestId("phone-shell")).toBeTruthy();
	});
});

// "Add app" opens a dialog that calls the server's desktop API, which needs the `desktop` feature. Without it the shell is
// reachable now (no redirect), so the entries that lead to that API must not be offered.
describe("Add app needs the desktop feature", () => {
	const openDockMenu = async () => {
		fireEvent.contextMenu(
			within(await dock()).getByRole("button", { name: "Machines" }),
		);
	};
	const openDrawer = async (user: ReturnType<typeof userEvent.setup>) => {
		await user.click(
			within(await dock()).getByRole("button", { name: "App Drawer" }),
		);
		await screen.findByRole("searchbox", { name: "Search apps" });
	};
	const openPalette = async (user: ReturnType<typeof userEvent.setup>) => {
		await user.click(
			within(await dock()).getByRole("button", { name: "Search" }),
		);
		const input = await screen.findByRole("combobox", { name: /Search apps/ });
		await user.type(input, "add app");
	};
	// The matched letters are marked, so the text is read from the rows rather than their accessible names.
	const paletteOptions = async () =>
		(await screen.findAllByRole("option")).map((o) => o.textContent);

	describe("with the feature", () => {
		it("the Dock menu offers Add app…", async () => {
			renderApp("/desktop");
			await openDockMenu();
			expect(
				await screen.findByRole("menuitem", { name: "Add app…" }),
			).toBeTruthy();
		});

		it("the App Drawer offers Add app", async () => {
			renderApp("/desktop");
			await openDrawer(userEvent.setup());
			expect(screen.getByRole("button", { name: /Add app/ })).toBeTruthy();
		});

		it("the palette offers Add app", async () => {
			renderApp("/desktop");
			await openPalette(userEvent.setup());
			expect(await paletteOptions()).toContain("Add app");
		});
	});

	describe("the same change with the feature", () => {
		it("is sent to the server", async () => {
			const user = userEvent.setup();
			renderApp("/desktop");
			await openDockMenu();
			await user.click(
				await screen.findByRole("menuitem", { name: "Magnification" }),
			);
			await waitFor(() => expect(mocks.prefsSet).toHaveBeenCalledOnce());
		});
	});

	describe("without the feature", () => {
		beforeEach(() => {
			mocks.features.mockResolvedValue(["home", "machines"]);
		});

		it("the Dock menu does not offer Add app…, but still has its other items", async () => {
			renderApp("/desktop");
			await openDockMenu();
			expect(
				await screen.findByRole("menuitem", { name: "Magnification" }),
			).toBeTruthy();
			expect(screen.queryByRole("menuitem", { name: "Add app…" })).toBeNull();
		});

		it("the App Drawer does not offer Add app, but still has New folder", async () => {
			renderApp("/desktop");
			await openDrawer(userEvent.setup());
			expect(screen.getByRole("button", { name: /New folder/ })).toBeTruthy();
			expect(screen.queryByRole("button", { name: /Add app/ })).toBeNull();
		});

		it("the palette does not offer Add app, but still finds the apps", async () => {
			const user = userEvent.setup();
			renderApp("/desktop");
			await openPalette(user);
			expect(
				screen.queryAllByRole("option").map((o) => o.textContent),
			).not.toContain("Add app");
			// Another action still shows up for another query.
			await user.clear(screen.getByRole("combobox"));
			await user.type(screen.getByRole("combobox"), "keyboard");
			expect(
				(await screen.findAllByRole("option")).map((o) => o.textContent),
			).toContain("Keyboard shortcuts");
		});

		it("a change made in the shell stays in this browser and is not sent to the server", async () => {
			const user = userEvent.setup();
			renderApp("/desktop");
			await openDockMenu();
			await user.click(
				await screen.findByRole("menuitem", { name: "Magnification" }),
			);
			// The save to the server is debounced (300 ms): wait it out.
			await new Promise((resolve) => setTimeout(resolve, 450));
			expect(mocks.prefsSet).not.toHaveBeenCalled();
			expect(localStorage.getItem("neo-desktop-prefs:v1")).toContain(
				'"magnification":{"enabled":false',
			);
		});
	});
});

describe("the neod menu", () => {
	const openNeoMenu = async () => {
		const user = userEvent.setup();
		await dock();
		await user.click(screen.getByRole("button", { name: "neod menu" }));
		return user;
	};

	it("has no Classic view: there is no classic layout to go to", async () => {
		renderApp("/desktop");
		await openNeoMenu();
		expect(
			await screen.findByRole("menuitem", { name: /About neo/ }),
		).toBeTruthy();
		expect(screen.queryByRole("menuitem", { name: /Classic view/ })).toBeNull();
	});

	it("About neod shows the version and the host", async () => {
		renderApp("/desktop");
		const user = await openNeoMenu();
		await user.click(
			await screen.findByRole("menuitem", { name: /About neo/ }),
		);
		const about = await screen.findByRole("dialog", { name: "About neod" });
		expect(await within(about).findByText("Version 0.0.1")).toBeTruthy();
		expect(within(about).getByText("neo-host · Debian 13")).toBeTruthy();
	});
});

// The server's desktop API answers only with the `desktop` feature and logs every refusal as an error, so nothing in either
// shell may call it without the feature: not a view switch, a Dock edit, nor a layout save.
describe("the server's desktop API needs the desktop feature", () => {
	const noDesktopCall = () => {
		expect(mocks.prefsGet).not.toHaveBeenCalled();
		expect(mocks.prefsSet).not.toHaveBeenCalled();
		expect(mocks.appsList).not.toHaveBeenCalled();
		expect(mocks.sourcesList).not.toHaveBeenCalled();
	};
	// A call would be debounced (300 ms) or asynchronous: let it happen if it were going to.
	const settle = () => new Promise((resolve) => setTimeout(resolve, 450));

	describe("without the feature", () => {
		beforeEach(() => {
			mocks.features.mockResolvedValue(["home", "machines"]);
		});

		it("the desktop: a Dock edit, the start app and the address bar make no desktop.* call", async () => {
			const user = userEvent.setup();
			const router = renderApp("/desktop");
			fireEvent.contextMenu(
				within(await dock()).getByRole("button", { name: "Machines" }),
			);
			await user.click(
				await screen.findByRole("menuitem", { name: "Magnification" }),
			);
			await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
			await settle();
			noDesktopCall();
		});

		it("the phone shell: a Dock edit makes no desktop.* call", async () => {
			mockViewport(false);
			const user = userEvent.setup();
			renderApp("/desktop");
			await user.click(
				await screen.findByRole("button", { name: "phone dock edit" }),
			);
			await settle();
			noDesktopCall();
		});

		it("the desktop with the Settings app: the neod menu offers no Desktop settings, and nothing asks the server", async () => {
			mocks.features.mockResolvedValue(["home", "machines", "settings"]);
			const user = userEvent.setup();
			renderApp("/desktop");
			expect(
				within(await dock()).getByRole("button", { name: "Settings" }),
			).toBeTruthy();
			await user.click(screen.getByRole("button", { name: "neod menu" }));
			expect(
				await screen.findByRole("menuitem", { name: /About neo/ }),
			).toBeTruthy();
			expect(
				screen.queryByRole("menuitem", { name: "Desktop settings" }),
			).toBeNull();
			await settle();
			noDesktopCall();
		});
	});

	describe("with the feature", () => {
		it("the desktop: the neod menu offers Desktop settings", async () => {
			const user = userEvent.setup();
			renderApp("/desktop");
			await dock();
			await user.click(screen.getByRole("button", { name: "neod menu" }));
			expect(
				await screen.findByRole("menuitem", { name: "Desktop settings" }),
			).toBeTruthy();
		});

		it("the desktop reads the server's preferences, and the start app is the one they name", async () => {
			mocks.prefsGet.mockResolvedValue({
				...defaultDesktopPrefs(),
				startApp: "last",
			});
			localStorage.setItem(
				"neo-recent-apps:v1",
				JSON.stringify(["builtin:docker"]),
			);
			renderApp("/desktop");
			expect(await screen.findByText("page at /docker")).toBeTruthy();
			expect(mocks.prefsGet).toHaveBeenCalled();
		});

		it("the phone shell: a Dock edit is sent to the server", async () => {
			mockViewport(false);
			const user = userEvent.setup();
			renderApp("/desktop");
			await user.click(
				await screen.findByRole("button", { name: "phone dock edit" }),
			);
			await waitFor(() => expect(mocks.prefsSet).toHaveBeenCalledOnce());
			expect(mocks.prefsSet.mock.calls[0]?.[0]).toMatchObject({
				accent: "pink",
			});
			expect(mocks.prefsGet).toHaveBeenCalled();
		});
	});
});

describe("the menu bar's status items", () => {
	it("shows the host and what needs attention, and the attention item opens the page that shows the cause", async () => {
		mocks.attention.mockResolvedValue([
			{
				id: "paused-ioerror:web01",
				level: "error",
				title: "web01 paused",
				detail: "disk error",
				href: "/machines/web01",
			},
		]);
		const user = userEvent.setup();
		renderApp("/desktop");
		expect(
			await screen.findByRole("status", { name: "Host neo-host" }),
		).toBeTruthy();
		await user.click(
			await screen.findByRole("button", { name: "1 item needs attention" }),
		);
		// A popover lists every item (P-41); a row opens the page that shows its cause.
		const menu = await screen.findByRole("menu", {
			name: "1 item needs attention",
		});
		expect(within(menu).getByText("1 item needs attention")).toBeTruthy();
		await user.click(
			within(menu).getByRole("menuitem", { name: "web01 paused" }),
		);
		expect(
			await screen.findByRole("region", { name: "Machines — web01" }),
		).toBeTruthy();
	});

	it("lists every item that needs attention in the popover of the menu bar", async () => {
		mocks.attention.mockResolvedValue([
			{
				id: "paused-ioerror:web01",
				level: "error",
				title: "web01 paused",
				detail: "disk error",
				href: "/machines/web01",
			},
			{
				id: "pool-below-reserve",
				level: "warn",
				title: "Pool below its reserve",
				detail: "",
				href: "/disk/reserve",
			},
		]);
		const user = userEvent.setup();
		renderApp("/desktop");
		await user.click(
			await screen.findByRole("button", { name: "2 items need attention" }),
		);
		const menu = await screen.findByRole("menu", {
			name: "2 items need attention",
		});
		expect(
			within(menu)
				.getAllByRole("menuitem")
				.map((item) => item.textContent),
		).toEqual(["web01 paused", "Pool below its reserve", "Open Overview"]);
	});

	// G3 I-1: the menu bar item of a stack opened nothing, because the server named the page `/stacks/<name>`.
	it.each([
		["the page the server names", "/docker/tracker/logs"],
		["the old /stacks/<name> link an older server sends", "/stacks/tracker"],
	])(
		"the attention item of a crash looping stack opens its logs (%s)",
		async (_what, href) => {
			mocks.attention.mockResolvedValue([
				{
					id: "stack-crashloop:tracker",
					level: "error",
					title: "tracker is crash looping",
					detail: "A container of tracker restarted 4 times.",
					href,
				},
			]);
			const user = userEvent.setup();
			renderApp("/desktop");
			await user.click(
				await screen.findByRole("button", { name: "1 item needs attention" }),
			);
			await user.click(
				await screen.findByRole("menuitem", {
					name: "tracker is crash looping",
				}),
			);
			expect(
				await screen.findByText("page at /docker/tracker/logs"),
			).toBeTruthy();
		},
	);
});

describe("network access", () => {
	it("leaves a hidden app out of the Dock, and keeps the apps of other levels", async () => {
		mocks.accessMine.mockResolvedValue(
			mine({ docker: "hidden", machines: "view" }),
		);
		renderApp("/desktop");
		await screen.findByText("page at /home");
		const names = within(await dock())
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toEqual([
			"Machines",
			"Terminal",
			"Settings",
			"Overview",
			"App Drawer",
			"Search",
			"All desktops",
		]);
	});

	it("keeps the Terminal while one of its two apps is there, and drops it when both are hidden", async () => {
		mocks.accessMine.mockResolvedValue(mine({ hostTerminal: "hidden" }));
		const first = renderApp("/desktop");
		await screen.findByText("page at /home");
		expect(
			within(await dock()).getByRole("button", { name: "Terminal" }),
		).toBeTruthy();
		first.history.destroy();
		cleanup();

		mocks.accessMine.mockResolvedValue(
			mine({ hostTerminal: "hidden", shells: "hidden" }),
		);
		renderApp("/desktop");
		await screen.findByText("page at /home");
		expect(
			within(await dock()).queryByRole("button", { name: "Terminal" }),
		).toBeNull();
	});

	it("leaves a hidden app out of the App Drawer and the launcher too", async () => {
		mocks.accessMine.mockResolvedValue(mine({ docker: "hidden" }));
		const user = userEvent.setup();
		renderApp("/desktop");
		await screen.findByText("page at /home");
		await user.click(
			within(await dock()).getByRole("button", { name: "App Drawer" }),
		);
		const drawer = await screen.findByRole("dialog");
		expect(within(drawer).getByText("Machines")).toBeTruthy();
		expect(within(drawer).queryByText("Docker")).toBeNull();
	});

	it("a deep link to a hidden app says it is not available from this network, and opens the start app", async () => {
		mocks.accessMine.mockResolvedValue(mine({ docker: "hidden" }));
		renderApp("/desktop?open=/docker/blog");
		await dock();
		const alert = await screen.findByRole("alert");
		expect(
			within(alert).getByText("Docker is not available from Tailscale."),
		).toBeTruthy();
		expect(screen.queryByText("page at /docker/blog")).toBeNull();
		expect(screen.getByRole("region", { name: "Overview" })).toBeTruthy();
	});

	it("a deep link to an app the host lacks still says it is switched off", async () => {
		mocks.features.mockResolvedValue(["home", "machines", "desktop"]);
		mocks.accessMine.mockResolvedValue(mine({ docker: "hidden" }));
		renderApp("/desktop?open=/docker/blog");
		await dock();
		expect(await screen.findByText("Docker is switched off")).toBeTruthy();
	});

	it("shows every app while the server cannot say what the network allows", async () => {
		mocks.accessMine.mockRejectedValue(new Error("unavailable"));
		renderApp("/desktop");
		await screen.findByText("page at /home");
		const names = within(await dock())
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toContain("Docker");
	});

	it("gives the phone shell only the apps this network may open", async () => {
		mockViewport(false);
		mocks.accessMine.mockResolvedValue(
			mine({ docker: "hidden", settings: "hidden" }, "internet"),
		);
		renderApp("/desktop");
		const phone = await screen.findByTestId("phone-shell");
		const shown = phone.dataset.apps?.split(",") ?? [];
		expect(shown).toEqual(
			expect.arrayContaining(["home", "machines", "terminal"]),
		);
		expect(shown).not.toContain("docker");
		expect(shown).not.toContain("settings");
		// Drop is open from the Internet in the preset: it stays.
		expect(shown).toContain("drop");
	});
});

describe("the session of the desktop", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("pings the server once a minute while it is signed in", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderApp("/desktop");
		await screen.findByText("page at /home");
		expect(mocks.ping).not.toHaveBeenCalled();
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(mocks.ping).toHaveBeenCalledTimes(1);
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(mocks.ping).toHaveBeenCalledTimes(2);
	});

	it("a session that ended locks the desktop: the windows stay, the heartbeat stops, and signing in lifts the lock", async () => {
		const user = userEvent.setup();
		const router = renderApp("/desktop");
		await user.click(
			within(await dock()).getByRole("button", { name: "Terminal" }),
		);
		await screen.findByText("page at /terminal/sessions");

		mocks.me.mockResolvedValue(null);
		act(() => announceSignedOut("Sign in first"));
		expect(
			await screen.findByRole("dialog", { name: "Signed out" }),
		).toBeTruthy();
		// The window is still there under the lock screen, and the page did not leave.
		expect(screen.getByText("page at /terminal/sessions")).toBeTruthy();
		expect(router.state.location.pathname).not.toBe("/login");
		expect(JSON.stringify(Object.keys(localStorage))).toContain("neo-desktop");

		mocks.login.mockResolvedValue({ kind: "session", csrfToken: "fresh" });
		mocks.me.mockResolvedValue({ csrfToken: "fresh" });
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Signed out" })).toBeNull(),
		);
		expect(screen.getByText("page at /terminal/sessions")).toBeTruthy();
	});

	it("does not ping while the lock screen is up", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderApp("/desktop");
		await screen.findByText("page at /home");
		mocks.me.mockResolvedValue(null);
		act(() => announceSignedOut("Sign in first"));
		await screen.findByRole("dialog", { name: "Signed out" });
		mocks.ping.mockClear();
		await act(() => vi.advanceTimersByTimeAsync(3 * 60_000));
		expect(mocks.ping).not.toHaveBeenCalled();
	});
});
