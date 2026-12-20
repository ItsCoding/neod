import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import {
	appFrame,
	dockButton,
	gotoApp,
	openFromDock,
	phoneDock,
} from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The native shell. On the desktop (native UI U1a): Dock labels, the drawer's Recent row, the theme choice and the Backups app.
// On the phone (U1b): the phone shell, its dock, the pins, the theme and the PWA files. Each group runs in its own project.

test.describe("the desktop shell", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: "home,machines,settings,settings.backups,desktop",
		},
	});

	test.beforeEach(({ isMobile }) => {
		test.skip(Boolean(isMobile), "desktop project only");
	});

	const dock = (page: Page) => page.getByRole("toolbar", { name: "Dock" });
	const dockItem = (page: Page, name: string) =>
		dock(page).getByRole("button", { name, exact: true });
	/** The window called `name`: a region of the window layer (pages have regions of their own, some with the same name). */
	const win = (page: Page, name: string) =>
		page
			.getByRole("region", { name, exact: true })
			.and(page.locator("section.wm-win"));
	const drawer = (page: Page) =>
		page.getByRole("dialog", { name: "App Drawer" });
	const root = (page: Page) => page.locator("html");

	async function openDesktop(
		page: Page,
		server: Parameters<typeof firstRunSetup>[1],
	) {
		await firstRunSetup(page, server);
		await page.goto("/desktop");
		await expect(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
	}

	async function openDrawer(page: Page) {
		await dockItem(page, "App Drawer").click();
		await expect(drawer(page)).toBeVisible();
	}

	/** Opens an app from the App Drawer (Overview is not in the default Dock); the Drawer closes with the launch. */
	async function launch(page: Page, title: string) {
		await openDrawer(page);
		await drawer(page)
			.getByRole("button", { name: new RegExp(`^${title}, `) })
			.click();
		await expect(win(page, title)).toBeVisible();
	}

	/** Resolves when the next `desktop.prefs.set` call has been answered (the page sends a burst of changes as one, after 300 ms). */
	const prefsSaved = (page: Page) =>
		page.waitForResponse(
			(response) =>
				response.url().includes("desktop.prefs.set") && response.ok(),
		);

	test("Overview opens, and its title bar shows the title without a breadcrumb", async ({
		page,
		server,
	}) => {
		await openDesktop(page, server);
		await launch(page, "Overview");
		const overview = win(page, "Overview");
		await expect(overview).toBeVisible();
		await expect(overview.locator(".wm-bar .wm-title")).toHaveText("Overview");
		await expect(
			overview.getByRole("navigation", { name: "Breadcrumb" }),
		).toHaveCount(0);
	});

	test("a running app that is not in the Dock can be kept there, and removed again once its window is closed", async ({
		page,
		server,
	}) => {
		await openDesktop(page, server);
		// Backups is not pinned by default: it is in the Dock only while it runs.
		await expect(dockItem(page, "Backups")).toHaveCount(0);
		await launch(page, "Backups");

		const saved = prefsSaved(page);
		await dockItem(page, "Backups").click({ button: "right" });
		await page.getByRole("menuitem", { name: "Keep in Dock" }).click();
		await saved;

		// The pin is the owner's: it is still there after a reload, and now offers to remove it.
		await page.reload();
		await expect(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
		await expect(dockItem(page, "Backups")).toBeVisible();
		await dockItem(page, "Backups").click({ button: "right" });
		await expect(
			page.getByRole("menuitem", { name: "Keep in Dock" }),
		).toHaveCount(0);
		const removed = prefsSaved(page);
		await page.getByRole("menuitem", { name: "Remove from Dock" }).click();
		await removed;

		// The window is still open, so the app stays in the Dock until it is closed.
		await expect(dockItem(page, "Backups")).toBeVisible();
		await win(page, "Backups")
			.getByRole("button", { name: "Close", exact: true })
			.click();
		await expect(dockItem(page, "Backups")).toHaveCount(0);
	});

	test("Quit closes the app's window, and the App Drawer lists the app under Recent", async ({
		page,
		server,
	}) => {
		await openDesktop(page, server);
		await launch(page, "Overview");

		await dockItem(page, "Overview").click({ button: "right" });
		await page.getByRole("menuitem", { name: "Quit" }).click();
		await expect(win(page, "Overview")).toHaveCount(0);

		await openDrawer(page);
		const recent = drawer(page).getByRole("region", { name: "Recent" });
		await expect(
			recent.getByRole("button", { name: /^Overview, / }),
		).toBeVisible();
	});

	test("the account menu's theme: Light, Dark and Auto that follows the system live", async ({
		page,
		server,
	}) => {
		await page.emulateMedia({ colorScheme: "dark" });
		await openDesktop(page, server);
		const bar = page.locator(".wm-menubar");
		const choose = async (name: "Auto" | "Light" | "Dark") => {
			await page.getByRole("button", { name: "Account menu" }).click();
			await page
				.getByRole("group", { name: "Theme" })
				.getByRole("button", { name, exact: true })
				.click();
			await page.keyboard.press("Escape");
		};

		await choose("Dark");
		await expect(root(page)).toHaveAttribute("data-theme", "dark");
		const darkBg = await bar.evaluate(
			(el) => getComputedStyle(el).backgroundColor,
		);

		await choose("Light");
		await expect(root(page)).toHaveAttribute("data-theme", "light");
		await expect
			.poll(() => bar.evaluate((el) => getComputedStyle(el).backgroundColor))
			.not.toBe(darkBg);

		await choose("Dark");
		await expect(root(page)).toHaveAttribute("data-theme", "dark");

		await choose("Auto");
		await page.emulateMedia({ colorScheme: "light" });
		await expect(root(page)).toHaveAttribute("data-theme", "light");
		await page.emulateMedia({ colorScheme: "dark" });
		await expect(root(page)).toHaveAttribute("data-theme", "dark");
	});

	test("the Backups app opens from the App Drawer in a window of its own", async ({
		page,
		server,
	}) => {
		await openDesktop(page, server);
		await openDrawer(page);
		await drawer(page)
			.getByRole("button", { name: /^Backups, / })
			.click();
		const backups = win(page, "Backups");
		await expect(backups).toBeVisible();
		// The page of /backups: the Overview of the app (this host has no backup feature on: the page says so).
		await expect(
			backups.getByRole("navigation", { name: "Backups sections" }),
		).toBeVisible();
		await expect(
			backups.getByText("Backups are not switched on here"),
		).toBeVisible();
		// One window per app: opening it again focuses this one.
		await openDrawer(page);
		await drawer(page)
			.getByRole("button", { name: /^Backups, / })
			.click();
		await expect(win(page, "Backups")).toHaveCount(1);
	});
});

// ---- the phone shell (U1b): project `phone` only ----

const PHONE_FEATURES = "home,machines,docker,terminal,settings,notes,desktop";
const MIRROR_KEY = "neo-desktop-prefs:v1";

/** Sets the owner up and opens the native shell on the phone: the dock is the sign that it is there. */
async function openPhoneShell(
	page: Page,
	server: Parameters<typeof firstRunSetup>[1],
	href = "/desktop",
) {
	await firstRunSetup(page, server);
	await page.goto(href);
	await expect(phoneDock(page)).toBeVisible();
}

const dockLabels = (page: Page) =>
	phoneDock(page).getByRole("button").allTextContents();

/** Resolves when the next `desktop.prefs.set` call has been answered (pins are saved after a 300 ms debounce). */
const savedPrefs = (page: Page) =>
	page.waitForResponse(
		(response) => response.url().includes("desktop.prefs.set") && response.ok(),
	);

/** Opens the sheet of an app in the dock: a long press, as a finger does it. */
async function longPress(page: Page, label: string) {
	await dockButton(page, label).click({ delay: 700 });
	await expect(page.getByRole("dialog", { name: label })).toBeVisible();
}

test.describe("the phone shell", () => {
	test.beforeEach(({ isMobile }) => {
		test.skip(!isMobile, "phone project only");
	});

	test.describe("with the Assistant", () => {
		test.use({
			serverEnv: { NEO_FEATURES: `${PHONE_FEATURES},assistant` },
		});

		test("the dock has the Assistant pinned, then Machines, Docker, Terminal and All apps (4 slots at 390 px)", async ({
			page,
			server,
		}) => {
			await openPhoneShell(page, server);
			expect(await dockLabels(page)).toEqual([
				"Assistant",
				"Machines",
				"Docker",
				"Terminal",
				"All apps",
			]);
			await expect(dockButton(page, "Assistant")).toHaveAttribute(
				"data-pinned",
				"true",
			);
			// The Overview is the app in front; nothing of the desktop is on the page.
			await expect(appFrame(page, "home")).toBeVisible();
			await expect(page.getByRole("toolbar", { name: "Menu bar" })).toHaveCount(
				0,
			);
		});

		test("an app opened from All apps takes the first recent slot", async ({
			page,
			server,
		}) => {
			await openPhoneShell(page, server);
			await openFromDock(page, "All apps");
			await page.getByRole("searchbox", { name: "Search apps" }).fill("note");
			await page.getByRole("button", { name: "Notes", exact: true }).click();
			await expect(appFrame(page, "notes")).toBeVisible();
			expect(await dockLabels(page)).toEqual([
				"Assistant",
				"Notes",
				"Machines",
				"Docker",
				"All apps",
			]);
			await expect(dockButton(page, "Notes")).toHaveAttribute(
				"aria-current",
				"page",
			);
		});

		test("a long press pins Docker, the pin is saved, and a 4th pin shows the limit toast", async ({
			page,
			server,
		}) => {
			await openPhoneShell(page, server);
			const saved = savedPrefs(page);
			await longPress(page, "Docker");
			await page
				.getByRole("dialog", { name: "Docker" })
				.getByRole("button", { name: "Pin to Dock" })
				.click();
			await expect(dockButton(page, "Docker")).toHaveAttribute(
				"data-pinned",
				"true",
			);
			await saved;
			// A reload brings the pin back from the server.
			await page.reload();
			await expect(dockButton(page, "Docker")).toHaveAttribute(
				"data-pinned",
				"true",
			);

			// Assistant, Docker and Machines are pinned: the 4 slots keep one for the recent apps.
			await dockButton(page, "Machines").click({ button: "right" });
			await page
				.getByRole("dialog", { name: "Machines" })
				.getByRole("button", { name: "Pin to Dock" })
				.click();
			// the fourth slot holds the app the shell started with (the Overview): pinning that one is the fourth pin
			await dockButton(page, "Overview").click({ button: "right" });
			await page
				.getByRole("dialog", { name: "Overview" })
				.getByRole("button", { name: "Pin to Dock" })
				.click();
			await expect(
				page.getByText("At most 3 apps can be pinned"),
			).toBeVisible();
			await expect(dockButton(page, "Overview")).toHaveAttribute(
				"data-pinned",
				"false",
			);
		});

		test("Edit Dock shows the pin controls and a hint, a tap pins instead of opening, Done leaves", async ({
			page,
			server,
		}) => {
			await openPhoneShell(page, server);
			await longPress(page, "Machines");
			await page
				.getByRole("dialog", { name: "Machines" })
				.getByRole("button", { name: "Edit Dock" })
				.click();
			await expect(
				page.getByText(/Tap an app to pin or unpin it/),
			).toBeVisible();
			await dockButton(page, "Docker").click();
			await expect(dockButton(page, "Docker")).toHaveAttribute(
				"data-pinned",
				"true",
			);
			// The tap pinned it: no app opened.
			await expect(appFrame(page, "docker")).toHaveCount(0);
			await dockButton(page, "Done").click();
			await expect(page.getByText(/Tap an app to pin or unpin it/)).toHaveCount(
				0,
			);
			await expect(dockButton(page, "All apps")).toBeVisible();
		});

		test("tapping the app in front pops it to its root", async ({
			page,
			server,
		}) => {
			await firstRunSetup(page, server);
			await gotoApp(page, "/machines/dev-debian-01");
			await expect(
				appFrame(page, "machines").getByText("dev-debian-01").first(),
			).toBeVisible();
			await openFromDock(page, "Machines");
			// The list of machines is the root: the machine's own screen is gone from the stack.
			await expect(
				appFrame(page, "machines").getByRole("link", {
					name: /dev-debian-01/,
				}),
			).toBeVisible();
		});

		test("a sheet hides the dock while it is open", async ({
			page,
			server,
		}) => {
			await openPhoneShell(page, server);
			await expect(phoneDock(page)).not.toHaveAttribute("data-away", /.+/);
			await longPress(page, "Docker");
			await expect(page.locator("nav.nx-dock")).toHaveAttribute(
				"data-away",
				"sheet",
			);
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog", { name: "Docker" })).toHaveCount(0);
			await expect(page.locator("nav.nx-dock")).not.toHaveAttribute(
				"data-away",
				"sheet",
			);
		});

		test("the theme follows the system under Auto, and an explicit Light chosen in Settings is kept", async ({
			page,
			server,
		}) => {
			await page.emulateMedia({ colorScheme: "dark" });
			await openPhoneShell(page, server);
			const html = page.locator("html");
			await expect(html).toHaveAttribute("data-theme", "dark");
			await page.emulateMedia({ colorScheme: "light" });
			await expect(html).toHaveAttribute("data-theme", "light");
			await page.emulateMedia({ colorScheme: "dark" });
			await expect(html).toHaveAttribute("data-theme", "dark");

			// Light, chosen in Settings > Appearance & Dock, stays whatever the system says.
			await page.goto("/settings/appearance");
			await appFrame(page, "settings")
				.getByRole("group", { name: "Theme" })
				.first()
				.getByRole("button", { name: "Light", exact: true })
				.click();
			await expect(html).toHaveAttribute("data-theme", "light");
			await page.goto("/desktop");
			await expect(phoneDock(page)).toBeVisible();
			await expect(html).toHaveAttribute("data-theme", "light");
			await page.emulateMedia({ colorScheme: "light" });
			await page.emulateMedia({ colorScheme: "dark" });
			await expect(html).toHaveAttribute("data-theme", "light");
		});

		test("a dark stored by the old build becomes Auto once; a dark chosen afterwards is kept", async ({
			page,
			server,
		}) => {
			await page.emulateMedia({ colorScheme: "light" });
			await openPhoneShell(page, server);
			const html = page.locator("html");
			// What the old build left behind: a "dark" nobody chose, and no migration marker.
			await page.evaluate(() => {
				localStorage.setItem("neo-theme", "dark");
				localStorage.removeItem("neo-theme:v2");
			});
			await page.reload();
			await expect(phoneDock(page)).toBeVisible();
			await expect(html).toHaveAttribute("data-theme", "light");

			// Dark, chosen in the new switch, sticks across a reload under a light system.
			await page.goto("/settings/appearance");
			await appFrame(page, "settings")
				.getByRole("group", { name: "Theme" })
				.first()
				.getByRole("button", { name: "Dark", exact: true })
				.click();
			await expect(html).toHaveAttribute("data-theme", "dark");
			await page.goto("/desktop");
			await expect(phoneDock(page)).toBeVisible();
			await expect(html).toHaveAttribute("data-theme", "dark");
		});

		test("the theme boot script loads without a session", async ({
			browser,
			server,
		}) => {
			const fresh = await browser.newContext({ baseURL: server.baseURL });
			try {
				const boot = await fresh.request.get("/theme-boot.js");
				expect(boot.status()).toBe(200);
				expect(boot.headers()["content-type"]).toMatch(/javascript/);
			} finally {
				await fresh.close();
			}
		});

		test("the manifest and the touch icon load without a session", async ({
			browser,
			server,
		}) => {
			const fresh = await browser.newContext({ baseURL: server.baseURL });
			try {
				const manifest = await fresh.request.get("/manifest.webmanifest");
				expect(manifest.status()).toBe(200);
				expect(manifest.headers()["content-type"]).toMatch(
					/^application\/manifest\+json/,
				);
				expect((await manifest.json()).start_url).toBe("/?source=pwa");
				const icon = await fresh.request.get("/icons/apple-touch-icon.png");
				expect(icon.status()).toBe(200);
				expect(icon.headers()["content-type"]).toMatch(/^image\/png/);
			} finally {
				await fresh.close();
			}
		});
	});

	test.describe("without the Assistant", () => {
		test.use({ serverEnv: { NEO_FEATURES: PHONE_FEATURES } });

		test("the dock has Machines, Docker, Terminal and the Overview", async ({
			page,
			server,
		}) => {
			await openPhoneShell(page, server);
			expect(await dockLabels(page)).toEqual([
				"Machines",
				"Docker",
				"Terminal",
				"Overview",
				"All apps",
			]);
		});
	});

	test.describe("on a server without the desktop feature", () => {
		test.use({
			serverEnv: { NEO_FEATURES: "home,machines,docker,terminal,settings" },
		});

		test("serves the phone shell, and a slot count stored in the browser is kept", async ({
			page,
			server,
		}) => {
			await page.addInitScript(
				([key]) => {
					if (!localStorage.getItem(key as string))
						localStorage.setItem(
							key as string,
							JSON.stringify({
								phoneDock: { pins: ["builtin:docker"], slots: 6 },
							}),
						);
				},
				[MIRROR_KEY],
			);
			await openPhoneShell(page, server);
			// 6 app slots and All apps; Docker is pinned, first.
			const labels = await dockLabels(page);
			expect(labels).toHaveLength(7);
			expect(labels[0]).toBe("Docker");
			expect(labels.at(-1)).toBe("All apps");
		});

		test("a page address opens the phone shell on that page, and the address follows the app in front", async ({
			page,
			server,
		}) => {
			await firstRunSetup(page, server);
			await page.goto("/machines");
			await expect(phoneDock(page)).toBeVisible();
			await expect(appFrame(page, "machines")).toBeVisible();
			await expect(page).toHaveURL(/\/machines$/);
			await openFromDock(page, "Docker");
			await expect(appFrame(page, "docker")).toBeVisible();
			await expect(page).toHaveURL(/\/docker/);
		});
	});
});
