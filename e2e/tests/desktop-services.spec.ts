import type { Locator, Page, Response } from "@playwright/test";
import {
	test as base,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
} from "../fixtures/mock-server.ts";
import {
	appFrame,
	dockButton,
	openFromDock,
	phoneDock,
} from "../fixtures/native.ts";
import {
	approveNewDevice,
	firstRunSetupWithNames,
	PASSWORD,
	PRESS_BUTTON,
} from "../fixtures/session.ts";

// Service windows and the Browser app on the mock host (spec 5.6, 5.7, 9.6). There is no real Caddy here: the route is a
// machine's web address on the mock gateway (`app.lab.example.test`, open to everyone, so no ticket), and the app itself
// is answered by Playwright. The panel is opened as `neo.lab.example.test`, which this browser resolves to the mock
// server (`--host-resolver-rules`), so the panel and the app share a site like on a real host. The ticket and grant flow
// against a real gateway is M7's `desktop-services.test.ts`.
const PANEL_HOST = "neo.lab.example.test";
const APP_URL = "https://app.lab.example.test/";

const test = base.extend({
	baseURL: async ({ server }, use) =>
		use(`http://${PANEL_HOST}:${new URL(server.baseURL).port}`),
});
test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,machines,terminal,settings,settings.network,gateway,machines.web-address,desktop,desktop.services",
		E2E_EXTRA_HOSTS: PANEL_HOST,
	},
	launchOptions: {
		args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"],
	},
});

// The desktop windows run in the desktop project; the cases whose title says "on the phone" run in the phone project only.
test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

const APP_HTML = "<!doctype html><title>app</title><h1>hello from the app</h1>";

/** Answers the app's address as a plain page; `hang` leaves the request unanswered (an address that never replies). */
async function serveApp(page: Page, mode: "page" | "hang" = "page") {
	await page.context().route(`${APP_URL}**`, async (route) => {
		if (mode === "hang") return;
		await route.fulfill({
			status: 200,
			contentType: "text/html",
			body: APP_HTML,
		});
	});
}

/** Sets up the gateway names and publishes dev-debian-01 on port 3000 as `app.lab.example.test`. */
async function publishApp(
	page: Page,
	server: Parameters<typeof firstRunSetupWithNames>[1],
) {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await page.goto("/machines/dev-debian-01/publishing");
	await expect(
		page.getByRole("button", { name: "Add web address" }),
	).toBeEnabled({ timeout: 20_000 });
	await page.getByRole("button", { name: "Add web address" }).click();
	await page.getByLabel("Name", { exact: true }).fill("app");
	await page.getByLabel("Port").fill("3000");
	await page.getByRole("button", { name: "Add web address" }).click();
	await expect(
		page.getByRole("link", { name: "Open", exact: true }),
	).toHaveAttribute("href", "https://app.lab.example.test");
}

const win = (page: Page, name: string) =>
	page
		.getByRole("region", { name, exact: true })
		.and(page.locator("section.wm-win"));

/** The window of a service (a web app), by its title: the Machines window of the same machine has that title too. */
const svcWin = (page: Page, name: string) =>
	win(page, name).and(page.locator('[data-app="service"]'));

/**
 * Opens the desktop with no window but what the test asks for: setting up left the Overview and the machine's page in the stored
 * layout, and the start app opens the Overview again, so the Overview is closed (a deep link opens its own window instead).
 */
async function openDesktop(page: Page, query = "") {
	await page.evaluate(() => localStorage.removeItem("neo-desktop:v2"));
	await page.goto(`/desktop${query}`);
	await expect(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
	if (query) return;
	const overview = page
		.locator("section.wm-win")
		.filter({ has: page.locator('[data-app-frame="home"]') });
	await expect(overview).toBeVisible();
	await overview.getByRole("button", { name: "Close" }).click();
	await expect(overview).toHaveCount(0);
}

/** Starts an entry of the launcher (Ctrl/Cmd+K) by typing part of its name. */
async function launch(page: Page, text: string) {
	await page.keyboard.press("ControlOrMeta+k");
	const input = page.getByRole("combobox", { name: /Search apps/ });
	await expect(input).toBeFocused();
	await input.fill(text);
	await page.keyboard.press("Enter");
}

const frameOf = (window: Locator) => window.locator("iframe");

test("Open in desktop from the Web address page opens a window with the app framed under the exact attributes", async ({
	page,
	server,
}) => {
	const violations: string[] = [];
	page.on("console", (message) => {
		if (message.text().includes("Content Security Policy"))
			violations.push(message.text());
	});
	await publishApp(page, server);
	await serveApp(page);

	await page.getByRole("button", { name: "Open in desktop" }).click();
	const app = svcWin(page, "dev-debian-01");
	await expect(app).toBeVisible();

	// The real address in a read-only strip, the app in a sandboxed frame without a way to navigate the desktop.
	await expect(app.getByLabel("Address of the app")).toHaveText(
		"app.lab.example.test",
	);
	const frame = frameOf(app);
	await expect(frame).toHaveCount(1);
	await expect(frame).toHaveAttribute("src", APP_URL);
	await expect(frame).toHaveAttribute(
		"sandbox",
		"allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals",
	);
	expect(await frame.getAttribute("sandbox")).not.toContain("top-navigation");
	await expect(frame).toHaveAttribute("allow", "clipboard-write; fullscreen");
	await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
	await expect(frame).toHaveAttribute("loading", "eager");
	await expect(
		app.frameLocator("iframe").getByText("hello from the app"),
	).toBeVisible();

	// It is a window of the service app with a Dock icon of its own (native UI B1.3); a second start focuses this one.
	const dock = page.getByRole("toolbar", { name: "Dock" });
	await expect(
		dock.getByRole("button", { name: "dev-debian-01" }),
	).toBeVisible();
	await expect(dock.getByRole("button", { name: "Web apps" })).toHaveCount(0);
	await launch(page, "dev-debian");
	await expect(page.locator('section.wm-win[data-app="service"]')).toHaveCount(
		1,
	);
	expect(violations).toEqual([]);
});

test("the launcher lists the app under Services; a deep link opens it, and a wrong one is ignored with a note", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await serveApp(page);

	await openDesktop(page);
	await page.keyboard.press("ControlOrMeta+k");
	await page.getByRole("combobox", { name: /Search apps/ }).fill("dev-debian");
	await expect(page.getByRole("dialog").getByText("Services")).toBeVisible();
	await page.keyboard.press("Escape");

	// The route id is whatever the server made: take it from the list the page itself reads.
	const routeId = await page.evaluate(async () => {
		const response = await fetch(
			`/trpc/desktop.services.list?batch=1&input=${encodeURIComponent(JSON.stringify({ 0: {} }))}`,
		);
		const body = (await response.json()) as {
			result: { data: { routeId: string }[] };
		}[];
		return body[0]?.result.data[0]?.routeId;
	});
	expect(routeId).toMatch(/^[a-z0-9]{12}$/);

	await openDesktop(page, `?open=${encodeURIComponent(`svc:${routeId}`)}`);
	await expect(svcWin(page, "dev-debian-01")).toBeVisible();
	await expect(page).toHaveURL(/\/desktop$/);

	await openDesktop(page, `?open=${encodeURIComponent("svc:zzzzzzzzzzzz")}`);
	await expect(page.getByText("That app is not available")).toBeVisible();
	await openDesktop(page, `?open=${encodeURIComponent("svc:../../x")}`);
	await expect(page.getByText("That app is not available")).toHaveCount(0);
});

test("an address that never answers shows the watchdog note after 15 s, with a real tab and Try again", async ({
	page,
	server,
	context,
}) => {
	test.setTimeout(90_000);
	await publishApp(page, server);
	await serveApp(page, "hang");

	await openDesktop(page);
	await launch(page, "dev-debian");
	const app = svcWin(page, "dev-debian-01");
	await expect(app).toBeVisible();
	await expect(frameOf(app)).toHaveCount(1);
	await expect(
		app.getByText("This app did not answer from this network"),
	).toHaveCount(0);
	await expect(
		app.getByText("This app did not answer from this network"),
	).toBeVisible({ timeout: 30_000 });
	await expect(
		app.getByText(/Over the published panel they will not/),
	).toBeVisible();

	// "Open in new tab": a real tab at the app's own address, with no handle on the panel.
	await serveApp(page);
	const popup = context.waitForEvent("page");
	await app.getByRole("button", { name: "Open in new tab" }).first().click();
	const tab = await popup;
	await tab.waitForURL(APP_URL);
	expect(await tab.evaluate(() => window.opener)).toBeNull();
	await tab.close();

	await expect(app.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("opened under another address than neod's own name, the window says why and offers a tab instead of a frame", async ({
	page,
	server,
	context,
}) => {
	await publishApp(page, server);
	await serveApp(page);

	// The panel at 127.0.0.1: another site than the app (the grant cookie would never arrive).
	await page.goto(`${server.baseURL}/login`);
	await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in" }).click();
	// 127.0.0.1 is another site, so another browser for the NUC: it waits for its approval.
	await expect(page.getByText(PRESS_BUTTON)).toBeVisible();
	await approveNewDevice(server, { button: true });
	await expect(page).toHaveURL(/\/home$/);
	await page.goto(`${server.baseURL}/desktop`);
	await expect(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
	await launch(page, "dev-debian");
	const app = svcWin(page, "dev-debian-01");
	await expect(
		app.getByText("Open neod at its own name to use apps in windows"),
	).toBeVisible();
	await expect(frameOf(app)).toHaveCount(0);

	const popup = context.waitForEvent("page");
	await app.getByRole("button", { name: "Open in new tab" }).last().click();
	await (await popup).waitForURL(APP_URL);
});

test("Only through the neod desktop: set from the Web address page, needs the gateway lock to open, switched back with the login", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await serveApp(page);

	const only = page.getByRole("switch", {
		name: "Only through the neod desktop",
	});
	await expect(only).toBeVisible();
	await expect(only).not.toBeChecked();
	await expect(
		page.getByText(/covers the web address only: a Cloudflare public hostname/),
	).toBeVisible();
	await only.click({ force: true });
	await expect(only).toBeChecked();
	await page.reload();
	await expect(
		page.getByRole("switch", { name: "Only through the neod desktop" }),
	).toBeChecked();

	// A desktop-only app needs a ticket, which needs the panel locked to the gateway: the window says so, in words.
	await page.getByRole("button", { name: "Open in desktop" }).click();
	const app = svcWin(page, "dev-debian-01");
	await expect(app.getByText("This app could not be opened")).toBeVisible();
	await expect(app.getByText(/Desktop apps need the gateway/)).toBeVisible();
	await expect(frameOf(app)).toHaveCount(0);
	await expect(
		app.getByRole("button", { name: "Open Names & DNS" }),
	).toBeVisible();
	await expect(app.getByText("Desktop only")).toBeVisible();

	// Back to open: nothing asks for a confirmation inside a session.
	await page.goto("/machines/dev-debian-01/publishing");
	const again = page.getByRole("switch", {
		name: "Only through the neod desktop",
	});
	await again.click({ force: true });
	await expect(again).not.toBeChecked();
});

test("the Browser app frames neod addresses only: external ones open a real tab, hostile ones nothing", async ({
	page,
	server,
	context,
}) => {
	await publishApp(page, server);
	await serveApp(page);
	await page
		.context()
		.route("https://example.com/**", (route) =>
			route.fulfill({ contentType: "text/html", body: "<h1>example</h1>" }),
		);

	await openDesktop(page);
	await launch(page, "Browser");
	const browser = win(page, "Browser");
	await expect(browser).toBeVisible();
	const bar = browser.getByRole("textbox", { name: "Address" });

	// the start page lists the app; the bar frames an address under the zone
	await expect(
		browser.getByRole("button", { name: /dev-debian-01/ }),
	).toBeVisible();
	await bar.fill("https://app.lab.example.test/docs");
	await bar.press("Enter");
	await expect(frameOf(browser)).toHaveCount(1);
	await expect(frameOf(browser)).toHaveAttribute(
		"src",
		"https://app.lab.example.test/docs",
	);
	await expect(frameOf(browser)).toHaveAttribute("sandbox", /allow-scripts/);

	// an external address: a real tab with no opener, and still no second frame, ever
	await browser.getByRole("button", { name: "New tab", exact: true }).click();
	const popup = context.waitForEvent("page");
	await bar.fill("https://example.com/page");
	await bar.press("Enter");
	const tab = await popup;
	await tab.waitForURL("https://example.com/page");
	expect(await tab.evaluate(() => window.opener)).toBeNull();
	await tab.close();
	await expect(
		browser.getByText("example.com opened in a new tab"),
	).toBeVisible();
	await expect(frameOf(browser)).toHaveCount(1);

	// hostile input opens nothing and frames nothing
	const pages = context.pages().length;
	for (const [address, message] of [
		["javascript:alert(1)", /Only http and https/],
		["data:text/html,<h1>x</h1>", /Only http and https/],
		["file:///etc/passwd", /Only http and https/],
		["https://app.lab.example.test@evil.test/", /user name or password/],
		["http://127.0.0.1:8080/", /special network/],
		["https://ghost.lab.example.test/", /No app has that name/],
	] as const) {
		await bar.fill(address);
		await bar.press("Enter");
		await expect(browser.getByText(message)).toBeVisible();
		await expect(frameOf(browser)).toHaveCount(1);
	}
	expect(context.pages()).toHaveLength(pages);
	await bar.fill(`http://${PANEL_HOST}:${new URL(server.baseURL).port}/home`);
	await bar.press("Enter");
	await expect(browser.getByText("That is neod itself")).toBeVisible();
	await expect(frameOf(browser)).toHaveCount(1);

	// tabs close; the frame of the first one goes with it
	await browser.getByRole("tab").first().click();
	await browser
		.getByRole("button", { name: /^Close tab/ })
		.first()
		.click();
	await expect(frameOf(browser)).toHaveCount(0);
});

// Native UI B1: one Browser window with its tabs in the title bar; every web app in a window of its own with its own Dock icon.
test("two Browser launches give one Browser window with two tabs in its title bar and Add app as its action", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await serveApp(page);
	await openDesktop(page);

	await launch(page, "Browser");
	const browser = win(page, "Browser");
	await expect(browser).toBeVisible();
	await expect(browser.getByRole("tab")).toHaveCount(1);
	await launch(page, "Browser");
	await expect(page.locator("section.wm-win")).toHaveCount(1);
	const bar = browser.locator(".wm-bar");
	await expect(
		bar.getByRole("tablist", { name: "Tabs" }).getByRole("tab"),
	).toHaveCount(2);
	// the strip is the title bar's, not the page's; New tab and Add app sit with it
	await expect(browser.locator(".br").getByRole("tablist")).toHaveCount(0);
	await expect(
		bar.getByRole("button", { name: "New tab", exact: true }),
	).toBeVisible();
	await expect(bar.getByRole("button", { name: "Add app" })).toBeVisible();
});

test("a Browser start page tile opens the app's own window and adds no Browser tab; two web apps are two Dock icons", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await serveApp(page);
	await page
		.context()
		.route("https://home-nas.lab.example.test/**", (route) =>
			route.fulfill({ status: 200, contentType: "text/html", body: APP_HTML }),
		);
	await openDesktop(page);
	await launch(page, "Browser");
	const browser = win(page, "Browser");

	// the tile opens the app in its own window; the Browser keeps its one tab and frames nothing
	await browser.getByRole("button", { name: /dev-debian-01/ }).click();
	const app = svcWin(page, "dev-debian-01");
	await expect(app).toBeVisible();
	await expect(frameOf(app)).toHaveCount(1);
	await expect(browser.getByRole("tab")).toHaveCount(1);
	await expect(frameOf(browser)).toHaveCount(0);

	// Add app, from the Browser's title bar: a device on the home network is routed through neo, then it is a second app
	await browser
		.locator(".wm-bar")
		.getByRole("button", { name: "Add app" })
		.click();
	const form = browser.getByRole("dialog", { name: "Add app" });
	await form.getByLabel("Name", { exact: true }).fill("Home NAS");
	await form
		.getByLabel("Address", { exact: true })
		.fill("http://192.168.1.50:8123");
	await form.getByRole("button", { name: "Check address" }).click();
	await expect(
		form.getByText(/Would route to 192\.168\.1\.50:8123/),
	).toBeVisible();
	await form.getByRole("button", { name: "Add app" }).click();
	await expect(form).toHaveCount(0);
	await browser.getByRole("button", { name: /Home NAS/ }).click();
	await expect(win(page, "Home NAS")).toBeVisible();

	// each app has its own Dock icon with its title; there is no "Web apps" entry
	const dock = page.getByRole("toolbar", { name: "Dock" });
	await expect(
		dock.getByRole("button", { name: "dev-debian-01" }),
	).toBeVisible();
	await expect(dock.getByRole("button", { name: "Home NAS" })).toBeVisible();
	await expect(dock.getByRole("button", { name: "Web apps" })).toHaveCount(0);

	// Quit closes that app's window only
	await dock
		.getByRole("button", { name: "Home NAS" })
		.click({ button: "right" });
	await page.getByRole("menuitem", { name: "Quit" }).click();
	await expect(win(page, "Home NAS")).toHaveCount(0);
	await expect(app).toBeVisible();
	await expect(dock.getByRole("button", { name: "Home NAS" })).toHaveCount(0);
});

/** Opens the phone shell and a library app by its name. */
async function openOnPhone(page: Page, name: string) {
	await page.goto("/desktop");
	await expect(phoneDock(page)).toBeVisible();
	await openFromDock(page, "All apps");
	await page.getByRole("searchbox", { name: "Search apps" }).fill(name);
	await page.getByRole("button", { name, exact: true }).click();
}

test("the Browser on the phone: a 2-column start page, an open page hides the dock, the tabs are a sheet", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await serveApp(page);
	await openOnPhone(page, "Browser");
	const browser = appFrame(page, "browser");
	await expect(browser).toBeVisible();

	// the start page: a 2-column grid under the Browser's own bar, which has Add app and Tabs
	await expect(
		browser.getByRole("button", { name: /dev-debian-01/ }),
	).toBeVisible();
	const columns = await browser
		.locator(".br-apps")
		.evaluate(
			(el) => getComputedStyle(el).gridTemplateColumns.split(" ").length,
		);
	expect(columns).toBe(2);
	const bar = browser.locator(".nx-nav");
	await expect(bar.getByText("New tab", { exact: true })).toBeVisible();
	await expect(bar.getByRole("button", { name: "Add app" })).toBeVisible();
	await expect(phoneDock(page)).toBeVisible();

	// a page: immersive (the dock is gone), a top bar with Back and the tab's title
	await browser
		.getByRole("textbox", { name: "Address" })
		.fill("https://app.lab.example.test/docs");
	await browser.getByRole("textbox", { name: "Address" }).press("Enter");
	await expect(frameOf(browser)).toHaveCount(1);
	await expect(phoneDock(page)).toBeHidden();
	await expect(bar.getByText("dev-debian-01", { exact: true })).toBeVisible();

	// the tabs sheet lists the tab; a new tab is the start page again
	await bar.getByRole("button", { name: "Tabs" }).click();
	const sheet = page.getByRole("dialog", { name: "Tabs" });
	await expect(sheet.getByRole("tab")).toHaveCount(1);
	await sheet.getByRole("button", { name: "New tab", exact: true }).click();
	await expect(sheet).toHaveCount(0);
	await expect(bar.getByText("New tab", { exact: true })).toBeVisible();
	await expect(frameOf(browser)).toHaveCount(1);

	// Back from a page returns to the start page of its tab (the page is closed, as Home does) and the dock comes back
	await bar.getByRole("button", { name: "Tabs" }).click();
	await sheet.getByRole("tab", { name: "dev-debian-01" }).click();
	await bar.getByRole("button", { name: "Back to Apps" }).click();
	await expect(frameOf(browser)).toHaveCount(0);
	await expect(phoneDock(page)).toBeVisible();
});

test("Add app on the phone is a sheet over the Browser", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await openOnPhone(page, "Browser");
	const browser = appFrame(page, "browser");
	await browser
		.locator(".nx-nav")
		.getByRole("button", { name: "Add app" })
		.click();
	const form = page.getByRole("dialog", { name: "Add app" });
	await expect(form).toBeVisible();
	await expect(form.getByLabel("Name", { exact: true })).toBeVisible();
	// a bottom sheet: it ends at the bottom edge of the screen
	const box = await form.boundingBox();
	const viewport = page.viewportSize();
	expect((box?.y ?? 0) + (box?.height ?? 0)).toBeGreaterThanOrEqual(
		(viewport?.height ?? 0) - 2,
	);
	await form.getByRole("button", { name: "Cancel" }).click();
	await expect(form).toHaveCount(0);
});

test("a web app on the phone opens full screen as its own app and shows in the dock's recents", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await serveApp(page);
	await openOnPhone(page, "dev-debian-01");
	const app = page.locator('[data-app-frame^="svc:"]').first();
	await expect(app).toBeVisible();
	await expect(frameOf(app)).toHaveCount(1);
	await expect(app.getByLabel("Address of the app")).toHaveText(
		"app.lab.example.test",
	);
	// full screen: no dock while it is in front, and the Browser was not involved
	await expect(phoneDock(page)).toBeHidden();
	await expect(appFrame(page, "browser")).toHaveCount(0);

	// Back returns to where it was opened from; the app is in the dock's recents
	await page.getByRole("button", { name: "Back", exact: true }).click();
	await expect(phoneDock(page)).toBeVisible();
	await expect(dockButton(page, "dev-debian-01")).toBeVisible();
});

test("the panel's CSP refuses a frame outside the zone, whatever the UI does", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	const response = await page.goto("/desktop");
	expect(response?.headers()["content-security-policy"]).toContain(
		"frame-src https://*.lab.example.test",
	);
	await expect(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();

	const blocked = await page.evaluate(
		() =>
			new Promise<{ directive: string; uri: string }>((resolve) => {
				document.addEventListener(
					"securitypolicyviolation",
					(event) =>
						resolve({
							directive: event.effectiveDirective,
							uri: event.blockedURI,
						}),
					{ once: true },
				);
				const frame = document.createElement("iframe");
				frame.src = "https://example.com/";
				document.body.append(frame);
			}),
	);
	expect(blocked.directive).toBe("frame-src");
	expect(blocked.uri).toContain("example.com");
});

test("Add app routes a home device through neod: a refused address writes nothing, an accepted one gets its own name and opens in a window", async ({
	page,
	server,
}) => {
	// the gateway is locked to its names once the first web address exists, as on a real host
	await publishApp(page, server);
	await page.context().route("https://home-nas.lab.example.test/**", (route) =>
		route.fulfill({
			status: 200,
			contentType: "text/html",
			body: APP_HTML,
		}),
	);
	await openDesktop(page);
	await page.getByRole("button", { name: "App Drawer", exact: true }).click();
	const drawer = page.getByRole("dialog", { name: "App Drawer" });
	await drawer.getByRole("button", { name: "Add app" }).click();
	const form = page.getByRole("dialog", { name: "Add app" });
	await form.getByLabel("Name", { exact: true }).fill("Home NAS");

	// a loopback address is refused before anything is routed
	await form
		.getByLabel("Address", { exact: true })
		.fill("http://127.0.0.1:8123");
	await expect(form.getByText(/loopback, link-local/)).toBeVisible();
	await expect(form.getByText("How should it open?")).toHaveCount(0);

	await form
		.getByLabel("Address", { exact: true })
		.fill("http://192.168.1.50:8123");
	await expect(
		form.getByRole("radio", { name: /Route through neo/ }),
	).toBeChecked();
	await expect(form.getByLabel("Name of the address")).toHaveValue("home-nas");
	await form.getByRole("button", { name: "Check address" }).click();
	await expect(
		form.getByText(/Would route to 192\.168\.1\.50:8123/),
	).toBeVisible();
	await form.getByRole("button", { name: "Add app" }).click();
	await expect(form).toHaveCount(0);

	// The route exists as a service and the app opens in a window titled with the app's name. It is desktop-only (the
	// default), and this mock host is not locked to the gateway, so the window says so instead of framing it; the framing
	// itself is the same path as every other service window.
	await page.getByRole("button", { name: "App Drawer", exact: true }).click();
	await drawer.getByRole("button", { name: /^Home NAS,/ }).click();
	const app = win(page, "Home NAS");
	await expect(app).toBeVisible();
	await expect(app.getByLabel("Address of the app")).toHaveText(
		"home-nas.lab.example.test",
	);
	await expect(app.getByText("Desktop only")).toBeVisible();
	await expect(app.getByText(/Desktop apps need the gateway/)).toBeVisible();
	await expect(frameOf(app)).toHaveCount(0);
});

// Milestone AI: the app's own icon. The mock host answers the icon search itself (port 3000 links an SVG icon from the page),
// the server serves it from the panel's own origin, and the Drawer, the Dock-less entry and the window title show it.
test("an app's own icon is served from the panel's origin, drawn in the Drawer and the window title, and nothing else is requested", async ({
	page,
	server,
}) => {
	const imageRequests: string[] = [];
	const iconResponses: Response[] = [];
	page.on("request", (request) => {
		if (request.resourceType() === "image") imageRequests.push(request.url());
	});
	page.on("response", (response) => {
		if (response.url().includes("/api/desktop/icon/"))
			iconResponses.push(response);
	});
	await publishApp(page, server);
	await serveApp(page);
	await openDesktop(page);

	await page.getByRole("button", { name: "App Drawer", exact: true }).click();
	const drawer = page.getByRole("dialog", { name: "App Drawer" });
	const entry = drawer.getByRole("button", { name: /^dev-debian-01,/ });
	// The server looks in the background; the list asks again until it has an answer.
	const picture = entry.locator("img.ai-img");
	await expect(picture).toHaveCount(1, { timeout: 30_000 });
	await expect(picture).toHaveAttribute(
		"src",
		/^\/api\/desktop\/icon\/[a-z0-9]{12}\?v=[a-f0-9]{12}$/,
	);
	await expect(picture).toHaveAttribute("alt", "");
	await expect(picture).toHaveAttribute("loading", "lazy");
	await expect
		.poll(() =>
			picture.evaluate(
				(img: HTMLImageElement) => img.complete && img.currentSrc !== "",
			),
		)
		.toBe(true);

	// What the browser was sent: an image from this origin, with the headers of the server's own.
	const src = (await picture.getAttribute("src")) ?? "";
	const loaded = iconResponses.find((r) => r.url().includes(src));
	expect(loaded?.status()).toBe(200);
	expect(loaded?.headers()["content-type"]).toBe(
		"image/svg+xml; charset=utf-8",
	);
	expect(loaded?.headers()["x-content-type-options"]).toBe("nosniff");
	expect(loaded?.headers()["content-security-policy"]).toContain("sandbox");
	// (The refusal of a document load or a script's fetch rests on the Sec-Fetch-* headers, which a browser sends over https
	// only; this mock panel is plain http, so that part is covered by the route's unit test.)

	// The window title bar shows the same picture.
	await entry.click();
	const app = svcWin(page, "dev-debian-01");
	await expect(app.locator(".wm-title img.ai-img")).toHaveCount(1);

	// Every image the page asked for came from the panel's own origin.
	const origin = new URL(page.url()).origin;
	expect(imageRequests.length).toBeGreaterThan(0);
	for (const url of imageRequests)
		expect(url.startsWith("data:") || new URL(url).origin === origin, url).toBe(
			true,
		);
});

test("when the picture does not load the Drawer falls back to the built-in glyph", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await serveApp(page);
	await page
		.context()
		.route("**/api/desktop/icon/**", (route) =>
			route.fulfill({ status: 404, body: "" }),
		);
	await openDesktop(page);
	await page.getByRole("button", { name: "App Drawer", exact: true }).click();
	const entry = page
		.getByRole("dialog", { name: "App Drawer" })
		.getByRole("button", { name: /^dev-debian-01,/ });
	// the list gives the URL, the request is refused, and the tile shows the glyph again
	await expect(entry.locator("svg.i")).toBeVisible({ timeout: 30_000 });
	await expect(entry.locator("img.ai-img")).toHaveCount(0);
});

// Open in: Browser tab. An app that cannot run in a frame is started in a real tab at its gateway address.
test("an app set to open in a Browser tab starts in a real tab and creates no window or frame", async ({
	page,
	server,
}) => {
	await publishApp(page, server);
	await serveApp(page);
	await openDesktop(page);

	await page.getByRole("button", { name: "App Drawer", exact: true }).click();
	const drawer = page.getByRole("dialog", { name: "App Drawer" });
	const entry = drawer.getByRole("button", { name: /^dev-debian-01,/ });
	await entry.click({ button: "right" });
	await page.getByRole("menuitem", { name: /Rename or change icon/ }).click();
	const dialog = page.getByRole("dialog", { name: /Customize/ });
	await dialog.getByLabel("Open in").selectOption("tab");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toHaveCount(0);

	// the Drawer closed or not, the entry now opens a tab
	if (!(await drawer.isVisible()))
		await page.getByRole("button", { name: "App Drawer", exact: true }).click();
	const popup = page.waitForEvent("popup");
	await drawer.getByRole("button", { name: /^dev-debian-01,/ }).click();
	const tab = await popup;
	await expect(tab).toHaveURL(/^https:\/\/app\.lab\.example\.test\//);
	await tab.close();
	await expect(page.locator("section.wm-win")).toHaveCount(0);
	await expect(page.locator("iframe")).toHaveCount(0);

	// and the choice is kept: the select shows it again
	await page.getByRole("button", { name: "App Drawer", exact: true }).click();
	await drawer
		.getByRole("button", { name: /^dev-debian-01,/ })
		.click({ button: "right" });
	await page.getByRole("menuitem", { name: /Rename or change icon/ }).click();
	await expect(
		page.getByRole("dialog", { name: /Customize/ }).getByLabel("Open in"),
	).toHaveValue("tab");
});
