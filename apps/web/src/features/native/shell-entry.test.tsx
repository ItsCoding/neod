import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { mockViewport } from "@/test/media";
import { renderApp } from "@/test/render-app";

/**
 * What the classic layout's own tests asserted (host name, one tab per built feature, the account menu, log out, the command
 * palette, the layout per width, accessibility, the auth gate, the Backups chords, the unencrypted banner), asserted against
 * the native shell at the page URLs: the menu bar's status item, the Dock, the account menu, the launcher, the phone dock.
 */

const mocks = vi.hoisted(() => ({
	me: vi.fn(),
	features: vi.fn(),
	health: vi.fn(),
	hostInfo: vi.fn(),
	logout: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: {
			me: { query: mocks.me },
			logout: { mutate: mocks.logout },
			// The sign-in page shows its form once this answered.
			status: { query: async () => ({ needsSetup: false }) },
		},
		features: { list: { query: mocks.features } },
		health: { get: { query: mocks.health } },
		host: { info: { query: mocks.hostInfo } },
		// /home renders the live Home page; these tests do not look at its data.
		metrics: {
			live: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
			history: { query: vi.fn().mockResolvedValue([]) },
		},
		attention: {
			list: { query: vi.fn().mockResolvedValue([]) },
			watch: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
		},
		terminal: { events: { subscribe: () => ({ unsubscribe: () => {} }) } },
		// the Overview's tiles of machines and stacks, with rows in them so that there is something to look at
		machines: {
			list: {
				query: async () =>
					(await import("@/features/machines/test-fixtures")).SEED_MACHINES,
			},
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		stacks: {
			list: {
				query: async () =>
					(await import("@/features/docker/test-fixtures")).SEED_STACKS,
			},
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		drop: {
			me: { mutate: () => Promise.resolve({ id: "d1", name: "Mac" }) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

// A window's page is tested in WindowRouterHost.test.tsx and in each app; here the window only has to exist.
vi.mock("@/features/desktop/RouterWindow", () => ({
	default: ({ href }: { href: string }) => <p>page at {href}</p>,
}));

const connection = vi.hoisted(() => ({ unencrypted: false }));

// The address check is covered by lib/connection.test.ts; here only the banner it drives is under test.
vi.mock("@/lib/connection", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/connection")>()),
	isUnencryptedRemote: () => connection.unencrypted,
}));

const ALL = ["home", "machines", "docker", "terminal", "settings"];

function signedIn(features: string[]) {
	mocks.me.mockResolvedValue({ csrfToken: "csrf" });
	mocks.features.mockResolvedValue(features);
}

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	connection.unencrypted = false;
	localStorage.clear();
	mocks.health.mockResolvedValue({ ok: true, version: "0.0.1" });
	mocks.hostInfo.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian 13",
		timeZone: "UTC",
	});
	mockViewport(true);
});

const dock = () => screen.findByRole("toolbar", { name: "Dock" });
const dockNames = async () =>
	within(await dock())
		.getAllByRole("button")
		.map((b) => b.getAttribute("aria-label"));
const phoneDock = () => screen.findByRole("navigation", { name: "Dock" });

describe("host name in the shell", () => {
	it("shows the host name as a static status item with the OS in its tooltip, and the host and OS in About neod", async () => {
		const user = userEvent.setup();
		signedIn(["home"]);
		renderApp("/home");

		const item = await screen.findByRole("status", { name: "Host neo-host" });
		await waitFor(() =>
			expect(
				screen
					.getByRole("status", { name: "Host neo-host" })
					.getAttribute("title"),
			).toBe("Debian 13"),
		);
		expect(item.textContent).toBe("neo-host");

		await user.click(screen.getByRole("button", { name: "neod menu" }));
		await user.click(
			await screen.findByRole("menuitem", { name: "About neod" }),
		);
		const about = await screen.findByRole("dialog", { name: "About neod" });
		expect(await within(about).findByText("Version 0.0.1")).toBeTruthy();
		expect(within(about).getByText("neo-host · Debian 13")).toBeTruthy();
	});

	it("is not a control: no button, no menu, nothing to switch", async () => {
		const user = userEvent.setup();
		signedIn(["home"]);
		renderApp("/home");

		const label = await screen.findByRole("status", { name: "Host neo-host" });
		expect(label.closest("button, a")).toBeNull();
		expect(label.querySelector("button, a")).toBeNull();
		expect(screen.queryByRole("button", { name: /^Host / })).toBeNull();
		await user.click(label);
		expect(screen.queryByRole("menu")).toBeNull();
	});

	it("falls back to the browser's host name when host.info fails", async () => {
		signedIn(["home"]);
		mocks.hostInfo.mockRejectedValue(new Error("Internal error"));
		renderApp("/home");

		const label = await screen.findByRole("status", {
			name: `Host ${location.hostname}`,
		});
		expect(label.textContent).toBe(location.hostname);
		expect(label.getAttribute("title")).toBeNull();
	});
});

describe("the Dock is the tab row", () => {
	it("with only home it has no app but the drawer and the search", async () => {
		signedIn(["home"]);
		renderApp("/home");
		expect(await dockNames()).toEqual([
			"Overview",
			"App Drawer",
			"Search",
			"All desktops",
		]);
		expect(screen.queryByRole("button", { name: "Machines" })).toBeNull();
		const bar = await dock();
		expect(bar.querySelector("[disabled], [aria-disabled='true']")).toBeNull();
	});

	it("lists an app for each built feature, Settings among them (it is an app now)", async () => {
		signedIn(ALL);
		renderApp("/home");
		// The Overview window is open (the start app): the Dock shows it beside the pinned apps.
		expect(await dockNames()).toEqual([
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

	it("Notes is in the Drawer when the notes feature is on, and nowhere when it is off", async () => {
		const user = userEvent.setup();
		signedIn([...ALL, "notes"]);
		renderApp("/home");
		await user.click(
			within(await dock()).getByRole("button", { name: "App Drawer" }),
		);
		const search = await screen.findByRole("searchbox", {
			name: "Search apps",
		});
		await user.type(search, "notes");
		expect(await screen.findByRole("button", { name: /^Notes/ })).toBeTruthy();
	});

	it("an app of a feature that is off does not exist", async () => {
		const user = userEvent.setup();
		signedIn(ALL);
		renderApp("/home");
		await user.click(
			within(await dock()).getByRole("button", { name: "App Drawer" }),
		);
		const search = await screen.findByRole("searchbox", {
			name: "Search apps",
		});
		await user.type(search, "notes");
		expect(screen.queryByRole("button", { name: /^Notes/ })).toBeNull();
	});
});

describe("account menu", () => {
	const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
		await user.click(
			await screen.findByRole("button", { name: "Account menu" }),
		);
	};

	it("holds Settings when the feature is built", async () => {
		signedIn(ALL);
		renderApp("/home");
		await openMenu(userEvent.setup());
		expect(
			await screen.findByRole("menuitem", { name: /Settings/ }),
		).toBeTruthy();
	});

	it("Settings opens the Settings app", async () => {
		const user = userEvent.setup();
		signedIn(ALL);
		const router = renderApp("/home");
		await openMenu(user);
		await user.click(await screen.findByRole("menuitem", { name: /Settings/ }));
		await waitFor(() =>
			expect(router.state.location.pathname).toMatch(/^\/settings/),
		);
	});

	describe("theme", () => {
		const open = async (user: ReturnType<typeof userEvent.setup>) => {
			await openMenu(user);
			return screen.findByRole("group", { name: "Theme" });
		};

		it("offers Auto, Light and Dark; Auto is the choice of a fresh browser", async () => {
			signedIn(ALL);
			renderApp("/home");
			const group = await open(userEvent.setup());
			expect(
				within(group)
					.getAllByRole("button")
					.map((b) => [
						b.getAttribute("aria-label"),
						b.getAttribute("aria-pressed"),
					]),
			).toEqual([
				["Auto", "true"],
				["Light", "false"],
				["Dark", "false"],
			]);
		});

		it("Light sets the light theme and Auto follows the system", async () => {
			const system = mockViewport(true, { scheme: "dark" });
			signedIn(ALL);
			renderApp("/home");
			const user = userEvent.setup();
			const group = await open(user);
			await user.click(within(group).getByRole("button", { name: "Light" }));
			expect(document.documentElement.dataset.theme).toBe("light");
			expect(
				within(group)
					.getByRole("button", { name: "Light" })
					.getAttribute("aria-pressed"),
			).toBe("true");

			await user.click(within(group).getByRole("button", { name: "Auto" }));
			expect(document.documentElement.dataset.theme).toBe("dark");
			system.setScheme("light");
			expect(document.documentElement.dataset.theme).toBe("light");
		});
	});

	it("has no Settings entry while the feature is not built", async () => {
		signedIn(["home"]);
		renderApp("/home");
		await openMenu(userEvent.setup());

		await screen.findByRole("menuitem", { name: /Command menu/ });
		expect(screen.queryByRole("menuitem", { name: /Settings/ })).toBeNull();
	});

	it("has the command menu, which opens the launcher", async () => {
		const user = userEvent.setup();
		signedIn(ALL);
		renderApp("/home");
		await openMenu(user);
		await user.click(
			await screen.findByRole("menuitem", { name: /Command menu/ }),
		);
		expect(
			await screen.findByRole("combobox", { name: /Search apps/ }),
		).toBeTruthy();
	});

	it("has Keyboard shortcuts, which opens the list", async () => {
		const user = userEvent.setup();
		signedIn(ALL);
		renderApp("/home");
		await openMenu(user);
		await user.click(
			await screen.findByRole("menuitem", { name: /Keyboard shortcuts/ }),
		);
		expect(
			await screen.findByRole("dialog", { name: "Keyboard shortcuts" }),
		).toBeTruthy();
	});
});

describe("log out", () => {
	it("confirms, signs out on the server and returns to /login", async () => {
		signedIn(["home"]);
		mocks.logout.mockResolvedValue({ ok: true });
		const router = renderApp("/home");
		const user = userEvent.setup();

		await user.click(
			await screen.findByRole("button", { name: "Account menu" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Log out/ }));
		expect(mocks.logout).not.toHaveBeenCalled();
		await user.click(await screen.findByRole("button", { name: "Log out" }));

		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
		expect(mocks.logout).toHaveBeenCalledOnce();
	});

	async function logOutFromMenu(user: ReturnType<typeof userEvent.setup>) {
		await user.click(
			await screen.findByRole("button", { name: "Account menu" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Log out/ }));
		await user.click(await screen.findByRole("button", { name: "Log out" }));
	}

	it("a log out the server did not confirm says so, stays signed in, and Try again ends it", async () => {
		signedIn(["home"]);
		mocks.logout.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		const router = renderApp("/home");
		const user = userEvent.setup();

		await logOutFromMenu(user);
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("Could not log out");
		expect(alert.textContent).toContain("The session is still open");
		// Nothing pretends: the page is where it was and the desktop is still signed in.
		expect(router.state.location.pathname).toBe("/home");
		expect(
			await screen.findByRole("button", { name: "Account menu" }),
		).toBeTruthy();

		mocks.logout.mockResolvedValue({ ok: true });
		await user.click(within(alert).getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
		expect(mocks.logout).toHaveBeenCalledTimes(2);
	});

	it("a session the server no longer has counts as logged out", async () => {
		signedIn(["home"]);
		mocks.logout.mockRejectedValue(
			new TRPCClientError("Sign in first", {
				result: {
					error: {
						message: "Sign in first",
						code: -32001,
						data: { neoCode: "UNAUTHENTICATED" },
					},
				},
			} as never),
		);
		const router = renderApp("/home");
		const user = userEvent.setup();
		await logOutFromMenu(user);
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
		expect(screen.queryByText("Could not log out")).toBeNull();
	});
});

describe("the launcher is the command palette", () => {
	const openLauncher = async (user: ReturnType<typeof userEvent.setup>) => {
		await user.keyboard("{Control>}k{/Control}");
		return screen.findByRole("combobox", { name: /Search apps/ });
	};

	it("opens with Ctrl+K and filters the entries", async () => {
		signedIn(ALL);
		renderApp("/home");
		const user = userEvent.setup();
		await dock();

		const input = await openLauncher(user);
		expect(
			screen.getAllByRole("option", { name: /Terminal/ }).length,
		).toBeGreaterThan(0);

		await user.type(input, "mach");

		expect(screen.getAllByRole("option")[0]?.textContent).toContain("Machines");
		expect(screen.queryByRole("option", { name: /Docker/ })).toBeNull();
	});

	it("offers only built features", async () => {
		signedIn(["home"]);
		renderApp("/home");
		const user = userEvent.setup();
		await dock();

		await openLauncher(user);

		expect(
			screen.getAllByRole("option", { name: /Overview/ }).length,
		).toBeGreaterThan(0);
		expect(screen.queryByRole("option", { name: /Machines/ })).toBeNull();
		expect(screen.queryByRole("option", { name: /New machine/ })).toBeNull();
	});

	it("opens with / when nothing is being typed", async () => {
		signedIn(ALL);
		renderApp("/home");
		const user = userEvent.setup();
		await dock();
		await user.keyboard("/");
		expect(
			await screen.findByRole("combobox", { name: /Search apps/ }),
		).toBeTruthy();
	});

	it("Toggle theme sets the opposite of the applied theme as an explicit choice", async () => {
		mockViewport(true, { scheme: "dark" });
		signedIn(ALL);
		renderApp("/home");
		const user = userEvent.setup();
		await dock();

		await user.type(await openLauncher(user), "toggle theme{Enter}");

		await waitFor(() =>
			expect(document.documentElement.dataset.theme).toBe("light"),
		);
		expect(localStorage.getItem("neo-theme")).toBe("light");
	});

	it("jumps to the highlighted page on Enter", async () => {
		signedIn(ALL);
		const router = renderApp("/home");
		const user = userEvent.setup();
		await dock();

		await user.type(await openLauncher(user), "docker{Enter}");

		await waitFor(() => expect(router.state.location.pathname).toBe("/docker"));
	});
});

describe("layout", () => {
	it("shows the Dock on a desktop and no phone dock", async () => {
		signedIn(ALL);
		renderApp("/home");
		await dock();

		expect(screen.queryByRole("navigation", { name: "Dock" })).toBeNull();
	});

	it("shows the phone dock and no desktop Dock below 720 px", async () => {
		mockViewport(false);
		signedIn(ALL);
		renderApp("/home");
		const nav = await phoneDock();

		expect(screen.queryByRole("toolbar", { name: "Dock" })).toBeNull();
		// four app slots and All apps at 390 px
		expect(within(nav).getAllByRole("button").length).toBeGreaterThanOrEqual(4);
		expect(within(nav).getByRole("button", { name: "All apps" })).toBeTruthy();
	});
});

describe.each([true, false])(
	"accessibility, desktop viewport: %s",
	(desktop) => {
		it("has no axe violations", async () => {
			mockViewport(desktop);
			signedIn(ALL);
			renderApp("/home");
			await (desktop ? dock() : phoneDock());
			if (desktop) await screen.findByText("page at /home");
			// the Overview behind them is drawn, tiles and all: a tile that crashed would be checked by nobody
			else {
				expect(
					(await screen.findAllByText("dev-debian-01")).length,
				).toBeGreaterThan(0);
				expect((await screen.findAllByText("jellyfin")).length).toBeGreaterThan(
					0,
				);
			}

			const result = await axe(document.body, {
				rules: { "color-contrast": { enabled: false } },
			});
			expect(
				result.violations.map((v) => v.nodes.map((n) => n.html.slice(0, 160))),
			).toEqual([]);
		});
	},
);

describe("auth gate", () => {
	it("redirects to /login when auth.me is null", async () => {
		mocks.me.mockResolvedValue(null);
		const router = renderApp("/home");

		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
		expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
	});

	it("redirects when the session ends before the features load", async () => {
		mocks.me.mockResolvedValue({ csrfToken: "csrf" });
		mocks.features.mockRejectedValue(
			new TRPCClientError("Sign in first", {
				result: {
					error: {
						message: "Sign in first",
						code: -32001,
						data: {
							code: "UNAUTHORIZED",
							httpStatus: 401,
							neoCode: "UNAUTHENTICATED",
						},
					},
				},
			}),
		);
		const router = renderApp("/home");

		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
	});

	it("shows an error with Try again when auth.me fails for another reason, and retries", async () => {
		mocks.me
			.mockRejectedValueOnce(new Error("fetch failed"))
			.mockResolvedValue({ csrfToken: "csrf" });
		mocks.features.mockResolvedValue(["home"]);
		renderApp("/home");
		const user = userEvent.setup();

		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("Could not reach neod");
		await user.click(within(alert).getByRole("button", { name: "Try again" }));

		expect(await dock()).toBeTruthy();
	});

	it("shows the same error with Try again when features.list fails for another reason", async () => {
		mocks.me.mockResolvedValue({ csrfToken: "csrf" });
		mocks.features.mockRejectedValue(new Error("500"));
		renderApp("/home");

		expect(
			within(await screen.findByRole("alert")).getByRole("button", {
				name: "Try again",
			}),
		).toBeTruthy();
		expect(document.querySelector("[aria-busy='true']")).toBeNull();
	});
});

describe("Backups app in the shell", () => {
	it("G then B opens it when the backups feature is built", async () => {
		signedIn([...ALL, "settings.backups"]);
		const router = renderApp("/home");
		const user = userEvent.setup();
		await dock();
		await screen.findByText("page at /home");

		await user.keyboard("gb");

		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/backups"),
		);
		expect(await screen.findByText("page at /backups")).toBeTruthy();
	});

	it("G then B does nothing without the backups feature", async () => {
		signedIn(ALL);
		const router = renderApp("/home");
		const user = userEvent.setup();
		await dock();
		await screen.findByText("page at /home");

		await user.keyboard("gb");

		expect(router.state.location.pathname).toBe("/home");
		expect(screen.queryByText("page at /backups")).toBeNull();
	});

	it("/backups opens the Backups app in its window", async () => {
		signedIn([...ALL, "settings.backups"]);
		renderApp("/backups");

		expect(await screen.findByText("page at /backups")).toBeTruthy();
		expect(await screen.findByRole("region", { name: "Backups" })).toBeTruthy();
	});

	it("is not in the Dock, and the launcher offers it", async () => {
		signedIn([...ALL, "settings.backups"]);
		renderApp("/home");
		const user = userEvent.setup();
		expect(await dockNames()).not.toContain("Backups");

		await user.keyboard("{Control>}k{/Control}");
		await screen.findByRole("combobox", { name: /Search apps/ });
		expect(screen.getByRole("option", { name: /Backups/ })).toBeTruthy();
	});
});

describe("unencrypted connection", () => {
	const WARNING =
		"This connection is not encrypted. Use the HTTPS address or Tailscale.";

	it("warns when the page is served over plain HTTP from another host", async () => {
		connection.unencrypted = true;
		signedIn(["home"]);
		renderApp("/home");

		expect(await screen.findByText(WARNING)).toBeTruthy();
	});

	it("shows no warning on HTTPS or loopback", async () => {
		connection.unencrypted = false;
		signedIn(["home"]);
		renderApp("/home");
		await dock();

		expect(screen.queryByText(WARNING)).toBeNull();
	});

	it("warns on the phone shell too", async () => {
		mockViewport(false);
		connection.unencrypted = true;
		signedIn(["home"]);
		renderApp("/home");

		expect(await screen.findByText(WARNING)).toBeTruthy();
	});
});
