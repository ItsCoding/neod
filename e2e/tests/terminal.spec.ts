import type { Page } from "@playwright/test";
import {
	expect,
	pinDomTerminalRenderer,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, phoneDock } from "../fixtures/native.ts";
import {
	confirmWithPassword,
	firstRunSetup,
	PASSWORD,
	signIn,
	signOut,
} from "../fixtures/session.ts";
import { totpCode } from "../fixtures/totp.ts";

const DESKTOP = { viewport: { width: 1440, height: 900 } };
const PHONE = {
	viewport: { width: 390, height: 844 },
	isMobile: true,
	hasTouch: true,
};

/** The xterm DOM renderer: one `div` per screen line. */
const screen = (page: Page) => page.locator(".xterm-rows");
/** A screen line that is exactly `text`: the echo of a typed command ("$ echo x") is another line. */
const line = (page: Page, text: string) =>
	page
		.locator(".xterm-rows > div")
		.filter({ hasText: new RegExp(`^${text}\\s*$`) });
const status = (page: Page) => page.locator(".trm-status");

/** Types one command line into the focused terminal and presses Enter. */
async function run(page: Page, command: string) {
	await page.keyboard.type(command);
	await page.keyboard.press("Enter");
}

/** Creates a host session from the new-session dialog and waits until this page controls it. */
async function createSession(page: Page, name: string): Promise<string> {
	await page.goto("/terminal/new");
	await page.getByLabel("Session name").fill(name);
	// a window says "Create session", the phone's sheet "Start session"
	await page.getByRole("button", { name: /^(Create|Start) session$/ }).click();
	await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
	await expect(status(page)).toContainText("Controller");
	return new URL(page.url()).pathname;
}

/** Step one of a sign-in with two-factor on: the password, then the code field appears. */
async function submitPassword(page: Page) {
	await page.goto("/login");
	await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.getByLabel("Code", { exact: true })).toBeVisible();
}

// Two devices of one owner are two browser contexts, each with its own localStorage (so its own device id).
// Both contexts are opened here, so the two-device tests run once, in the desktop project.
test.describe("two devices, one session", () => {
	test("desktop and phone share a session: mirror, takeover, and a closed tab reopens with its output", async ({
		browser,
		server,
	}, testInfo) => {
		test.skip(
			testInfo.project.name !== "desktop",
			"opens its own desktop and phone contexts",
		);
		const desktopContext = await browser.newContext({
			...DESKTOP,
			baseURL: server.baseURL,
		});
		const phoneContext = await browser.newContext({
			...PHONE,
			baseURL: server.baseURL,
		});
		await pinDomTerminalRenderer(desktopContext);
		await pinDomTerminalRenderer(phoneContext);
		const desk = await desktopContext.newPage();
		await firstRunSetup(desk, server);
		const path = await createSession(desk, "shared");
		await run(desk, "echo hello");
		await expect(line(desk, "hello")).toHaveCount(1);

		// The phone opens the same session while the desktop controls it, so it attaches as a mirror.
		const phone = await phoneContext.newPage();
		await signIn(phone, server, PASSWORD);
		await phone.goto(path);
		// The phone shows no role in its status line; a mirror is the one that offers "Take over".
		await expect(
			phone.getByRole("button", { name: "Take over" }),
		).toBeVisible();
		await expect(line(phone, "hello")).toHaveCount(1);

		// A mirror cannot type: the phone's keys go nowhere. The desktop's next line still reaches the mirror.
		await phone.keyboard.type("echo mirror-typed");
		await phone.keyboard.press("Enter");
		await run(desk, "echo desk-line");
		await expect(line(phone, "desk-line")).toHaveCount(1);
		await expect(screen(phone)).not.toContainText("mirror-typed");

		// Take over from the phone: the desktop is demoted to a mirror and is told the session moved.
		await phone.getByRole("button", { name: "Take over" }).first().click();
		await expect(phone.getByRole("button", { name: "Take over" })).toHaveCount(
			0,
		);
		await expect(desk.getByText(/Session moved to/)).toBeVisible();
		await run(phone, "echo phone-line");
		await expect(line(phone, "phone-line")).toHaveCount(1);
		await expect(line(desk, "phone-line")).toHaveCount(1);
		await expect(screen(desk)).not.toContainText("mirror-typed");

		// Close the desktop tab and open the session again: the earlier output is still on screen.
		await desk.close();
		const reopened = await desktopContext.newPage();
		await reopened.goto(path);
		await expect(line(reopened, "hello")).toHaveCount(1);
		await expect(line(reopened, "phone-line")).toHaveCount(1);

		await Promise.all([desktopContext.close(), phoneContext.close()]);
	});

	test("killing a session from the sessions manager ends it", async ({
		page,
		server,
	}, testInfo) => {
		test.skip(
			testInfo.project.name !== "desktop",
			"the sessions table is checked on desktop",
		);
		await firstRunSetup(page, server);
		await createSession(page, "doomed");
		await page.goto("/terminal/sessions");
		await page.getByRole("button", { name: "More actions for doomed" }).click();
		await page.getByRole("menuitem", { name: "Kill session…" }).click();
		const confirm = page.getByRole("dialog", { name: /Kill “doomed”\?/ });
		await expect(confirm).toBeVisible();
		await confirm.getByRole("button", { name: "Kill session" }).click();
		await expect(page.getByText("Session killed")).toBeVisible();
		// gone at once: nothing is left to remove
		await expect(page.getByText("No sessions yet")).toBeVisible();
		await expect(page.getByRole("region", { name: "Recent" })).toHaveCount(0);
	});
});

test.describe("two-factor sign-in", () => {
	// RFC 6238 appendix B, SHA-1: the secret is the ASCII "12345678901234567890".
	test("the TOTP helper matches the RFC 6238 vectors", () => {
		const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
		expect(totpCode(secret, 59_000)).toBe("287082");
		expect(totpCode(secret, 1_111_111_109_000)).toBe("081804");
		expect(totpCode(secret, 1_234_567_890_000)).toBe("005924");
	});

	test("set up, sign in with a code, and sign in once with a recovery code", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await page.goto("/settings/sign-in");
		await page.getByRole("button", { name: "Set up two-factor" }).click();
		await confirmWithPassword(page);
		const setup = page.getByRole("dialog", { name: /two-factor/i });
		// The setup key is shown on the first step; the next step asks for the first code.
		const secret = (
			await setup.getByLabel("Setup key", { exact: true }).inputValue()
		).replace(/\s/g, "");
		await setup.getByRole("button", { name: "Next" }).click();
		await setup.getByLabel("6-digit code").fill(totpCode(secret));
		await setup.getByRole("button", { name: "Turn on two-factor" }).click();
		await expect(setup.locator(".set-codes code")).toHaveCount(10);
		const codes = await setup.locator(".set-codes code").allTextContents();
		await setup.getByLabel("I have stored these recovery codes").check();
		await setup.getByRole("button", { name: "Done" }).click();
		await expect(page.getByText("Authenticator app is on")).toBeVisible();

		// Setup used this time step's code, and a step is accepted once: sign in with the next step's code.
		await signOut(page);
		await submitPassword(page);
		await page
			.getByLabel("Code", { exact: true })
			.fill(totpCode(secret, Date.now() + 30_000));
		await page.getByRole("button", { name: "Sign in" }).click();
		await expect(page).toHaveURL(/\/home$/);

		// A recovery code signs in once; the same code is refused at the next sign-in.
		const recovery = codes[0] ?? "";
		await signOut(page);
		await submitPassword(page);
		await page.getByLabel("Code", { exact: true }).fill(recovery);
		await page.getByRole("button", { name: "Sign in" }).click();
		await expect(page).toHaveURL(/\/home$/);
		await page.goto("/settings/sign-in");
		await expect(page.getByText("9 of 10 recovery codes left")).toBeVisible();
		await signOut(page);
		await submitPassword(page);
		await page.getByLabel("Code", { exact: true }).fill(recovery);
		await page.getByRole("button", { name: "Sign in" }).click();
		await expect(page.getByRole("alert")).toHaveText("Invalid credentials");
		await expect(page.getByLabel("Code", { exact: true })).toBeVisible();
	});
});

// Native UI B2: the Terminal is one window (desktop) or one app (phone); its sessions are tabs in the title bar.
test.describe("the Terminal in the native shell", () => {
	test.use({
		serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
	});

	// The desktop cases run in the desktop project, the cases whose title says "on the phone" in the phone project.
	test.beforeEach(({ isMobile }, testInfo) => {
		const phone = testInfo.title.includes("on the phone");
		test.skip(Boolean(isMobile) !== phone, "runs in the other project");
	});

	const terminalWindow = (page: Page) =>
		page
			.locator("section.wm-win")
			.filter({ has: page.locator('[data-app-frame="terminal"]') });
	const barTabs = (page: Page) =>
		terminalWindow(page).locator(".wm-bar").getByRole("tab");
	/** The open session is attached: the desktop status bar says who controls it, the phone's status line says connected. */
	const connected = (page: Page) =>
		expect(page.locator(".trm-status, .trm-pstat")).toContainText(
			/Controller|Connected/,
		);
	const tiles = (page: Page) =>
		appFrame(page, "terminal").getByRole("region", { name: "Start" });

	/** Creates a session from the "New session with options…" tile of the start screen, as the owner does. */
	async function newSession(page: Page, name: string) {
		await page
			.getByRole("region", { name: "Start" })
			.getByRole("link", { name: /New session/ })
			.click();
		const dialog = page.getByRole("dialog", { name: "New terminal session" });
		await dialog.getByLabel("Session name").fill(name);
		await dialog
			.getByRole("button", { name: /^(Create|Start) session$/ })
			.click();
		await connected(page);
	}

	/** The options of a new session once tabs exist: the arrow beside "+" in the title bar. */
	async function optionsFromBar(page: Page) {
		await terminalWindow(page)
			.locator(".wm-bar")
			.getByRole("button", { name: "Choose where to start a session" })
			.click();
		await page
			.getByRole("option", { name: "New session with options…" })
			.click();
	}

	test("two sessions are two tabs in the title bar of one Terminal window, and closing one leaves the other", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		await expect(tiles(page)).toBeVisible();
		await expect(
			tiles(page).getByRole("link", { name: /Files/ }),
		).toBeVisible();
		await expect(
			tiles(page).getByRole("button", { name: /VS Code/ }),
		).toBeVisible();

		await newSession(page, "alpha");
		await expect(barTabs(page)).toHaveCount(1);
		// the arrow's "New session with options…" opens them over the start screen; the second session is a second tab
		await optionsFromBar(page);
		const dialog = page.getByRole("dialog", { name: "New terminal session" });
		await dialog.getByLabel("Session name").fill("beta");
		await dialog.getByRole("button", { name: "Create session" }).click();
		await connected(page);
		await expect(barTabs(page)).toHaveCount(2);
		await expect(barTabs(page).nth(1)).toHaveAttribute("aria-selected", "true");
		await expect(terminalWindow(page)).toHaveCount(1);

		// Close tab asks, and leaving the session running only takes its tab away
		await terminalWindow(page)
			.getByRole("button", { name: "Close beta" })
			.click();
		await page
			.getByRole("button", { name: "Leave running in the background" })
			.click();
		await expect(barTabs(page)).toHaveCount(1);
		await expect(barTabs(page).first()).toContainText("alpha");
		// ...and the last one shows the welcome screen again, the session still in the list
		await terminalWindow(page)
			.getByRole("button", { name: "Close alpha" })
			.click();
		await page
			.getByRole("button", { name: "Leave running in the background" })
			.click();
		await expect(tiles(page)).toBeVisible();
		await expect(
			appFrame(page, "terminal").getByText("alpha").first(),
		).toBeVisible();
		await expect(terminalWindow(page)).toHaveCount(1);
	});

	/** The tabs of the `n`th Terminal window (opening order), by their names. */
	const tabsOf = (page: Page, n: number) =>
		terminalWindow(page).nth(n).locator(".wm-bar .trm-tab-n");

	/** A further session with a name of its own, from the title bar. */
	async function plusSession(page: Page, name: string) {
		await optionsFromBar(page);
		const dialog = page.getByRole("dialog", { name: "New terminal session" });
		await dialog.getByLabel("Session name").fill(name);
		await dialog.getByRole("button", { name: "Create session" }).click();
		await connected(page);
	}

	// the strip and the rows' state dot are on this page, and their styles came with the session page only
	test("Sessions loaded on its own shows the title bar's tabs styled", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		await newSession(page, "alpha");
		// a full load: only what this page itself asks for is there
		await page.goto("/terminal/sessions");
		await expect(barTabs(page).first()).toHaveCSS("display", "flex");
	});

	test("tabs are reordered and renamed, move to another window and back, and both windows come back after a reload", async ({
		page,
		server,
	}) => {
		await pinDomTerminalRenderer(page.context());
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		await newSession(page, "alpha");
		await plusSession(page, "beta");
		await plusSession(page, "gamma");
		await expect(tabsOf(page, 0)).toHaveText(["alpha", "beta", "gamma"]);
		await run(page, "echo still-here");
		await expect(line(page, "still-here")).toHaveCount(1);

		// Drag gamma in front of alpha.
		const tab = (name: string) =>
			barTabs(page).filter({ hasText: new RegExp(`^${name}$`) });
		const from = await tab("gamma").boundingBox();
		const to = await tab("alpha").boundingBox();
		if (!from || !to) throw new Error("tabs not on screen");
		await page.mouse.move(from.x + 30, from.y + from.height / 2);
		await page.mouse.down();
		await page.mouse.move(to.x + 4, to.y + to.height / 2, { steps: 10 });
		await page.mouse.up();
		await expect(tabsOf(page, 0)).toHaveText(["gamma", "alpha", "beta"]);
		// the drag did not choose another tab
		await expect(tab("gamma")).toHaveAttribute("aria-selected", "true");

		// Rename in place.
		await tab("beta").dblclick();
		await page.getByRole("textbox", { name: "Session name" }).fill("build");
		await page.keyboard.press("Enter");
		await expect(tabsOf(page, 0)).toHaveText(["gamma", "alpha", "build"]);
		// renaming did not maximize the window
		await expect(terminalWindow(page)).not.toHaveClass(/is-max/);

		// The tab on screen moves to a window of its own, tiled right; the first window shows its neighbour.
		await tab("gamma").click();
		await connected(page);
		await run(page, "echo moved-along");
		await expect(line(page, "moved-along")).toHaveCount(1);
		await tab("gamma").click({ button: "right" });
		await page
			.getByRole("menuitem", { name: "Move to new window on the right" })
			.click();
		await expect(terminalWindow(page)).toHaveCount(2);
		await expect(tabsOf(page, 0)).toHaveText(["alpha", "build"]);
		await expect(tabsOf(page, 1)).toHaveText(["gamma"]);
		// the session kept running: its output is on screen in the new window, which is in front and controls it
		const second = terminalWindow(page).nth(1);
		await expect(second).toHaveClass(/is-focus/);
		await expect(second.locator(".xterm-rows")).toContainText("moved-along");
		await expect(second.locator(".trm-status")).toContainText("Controller");
		await expect(
			terminalWindow(page).first().locator(".trm-status"),
		).toContainText("Controller");
		// only the tab in front is attached: each window shows one terminal
		await expect(page.locator(".xterm-rows")).toHaveCount(2);

		// A reload brings both windows back, each with its tabs.
		await page.waitForTimeout(800);
		await page.reload();
		await expect(terminalWindow(page)).toHaveCount(2);
		await expect(tabsOf(page, 0)).toHaveText(["alpha", "build"]);
		await expect(tabsOf(page, 1)).toHaveText(["gamma"]);
		await expect(second.locator(".xterm-rows")).toContainText("moved-along");

		// Back into the first window; the window left empty closes.
		await second.locator(".wm-bar").getByRole("tab").click({ button: "right" });
		await page.getByRole("menuitem", { name: "Move to Window 1" }).click();
		await expect(terminalWindow(page)).toHaveCount(1);
		await expect(tabsOf(page, 0)).toHaveText(["alpha", "build", "gamma"]);
		await expect(page.locator(".xterm-rows")).toContainText("moved-along");
		await expect(page.locator(".trm-status")).toContainText("Controller");
	});

	test("a tab is dragged out into its own window and docked back, and closing the window asks once about both sessions", async ({
		page,
		server,
	}) => {
		await pinDomTerminalRenderer(page.context());
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		await newSession(page, "alpha");
		await plusSession(page, "beta");
		await run(page, "echo dragged-along");
		await expect(line(page, "dragged-along")).toHaveCount(1);

		/** Press the tab `name` of window `n` and move there; the caller lets go. */
		const drag = async (n: number, name: string, x: number, y: number) => {
			const box = await terminalWindow(page)
				.nth(n)
				.locator(".wm-bar")
				.getByRole("tab")
				.filter({ hasText: new RegExp(`^${name}$`) })
				.boundingBox();
			if (!box) throw new Error("tab not on screen");
			await page.mouse.move(box.x + 30, box.y + box.height / 2);
			await page.mouse.down();
			await page.mouse.move(x, y, { steps: 10 });
		};

		// Out of the title bar, over the lower part of the screen: a window of its own.
		await drag(0, "beta", 500, 620);
		await expect(
			page.getByText("Release to open in a new window"),
		).toBeVisible();
		await page.mouse.up();
		await expect(terminalWindow(page)).toHaveCount(2);
		await expect(tabsOf(page, 0)).toHaveText(["alpha"]);
		await expect(tabsOf(page, 1)).toHaveText(["beta"]);
		const second = terminalWindow(page).nth(1);
		await expect(second.locator(".xterm-rows")).toContainText("dragged-along");
		await expect(second.locator(".trm-status")).toContainText("Controller");

		// Back onto the first window's title bar; the window left empty closes without a question.
		const bar = await terminalWindow(page)
			.first()
			.locator(".wm-bar .trm-tabs-s")
			.boundingBox();
		if (!bar) throw new Error("no title bar");
		await drag(1, "beta", bar.x + bar.width + 20, bar.y + bar.height / 2);
		await expect(page.getByText("Add to Window 1")).toBeVisible();
		await page.mouse.up();
		await expect(terminalWindow(page)).toHaveCount(1);
		await expect(tabsOf(page, 0)).toHaveText(["alpha", "beta"]);
		await expect(page.locator(".xterm-rows")).toContainText("dragged-along");
		await expect(page.locator(".trm-status")).toContainText("Controller");

		// One question for the window; leaving it, both sessions keep running.
		await terminalWindow(page)
			.getByRole("button", { name: "Close", exact: true })
			.click();
		const ask = page.getByRole("dialog", { name: "Close this window?" });
		await expect(ask.getByRole("listitem")).toHaveText(["alpha", "beta"]);
		await ask.getByRole("button", { name: "Close window" }).click();
		await expect(ask).toHaveCount(0);
		await expect(terminalWindow(page)).toHaveCount(0);
		await gotoApp(page, "/terminal/sessions");
		await expect(tabsOf(page, 0)).toHaveText(["alpha", "beta"]);
		// the sidebar's "Start" counts the sessions that run
		await expect(
			page
				.getByRole("navigation", { name: "Terminal sections" })
				.getByRole("link", { name: /^Start/ }),
		).toContainText("2");
	});

	test("right click and the keyboard open a session's menu in the sidebar, the list and a machine's heading", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		await newSession(page, "alpha");
		const sidebar = page.getByRole("navigation", {
			name: "Terminal sections",
		});
		const entry = (name: string) =>
			sidebar.getByRole("link", { name: new RegExp(`^${name}`) });
		const menu = page.getByRole("menu");

		// rename in place, from a right click
		await entry("alpha").click({ button: "right" });
		await expect(menu.getByRole("menuitem")).toHaveText([
			"Open",
			"Open in a new window",
			"Rename…",
			"Detach",
			"Kill session…",
		]);
		await menu.getByRole("menuitem", { name: "Rename…" }).click();
		const field = sidebar.getByRole("textbox", { name: "Session name" });
		await expect(field).toBeFocused();
		await field.fill("release");
		await field.press("Enter");
		await expect(entry("release")).toBeVisible();
		await expect(barTabs(page)).toHaveText(["release"]);

		// Shift+F10 on the focused entry, and Escape gives it the keyboard back
		await entry("release").focus();
		await page.keyboard.press("Shift+F10");
		await expect(menu).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(menu).toHaveCount(0);
		await expect(entry("release")).toBeFocused();

		// the machine's heading
		await sidebar.getByText("This host").click({ button: "right" });
		await expect(menu.getByRole("menuitem")).toHaveText([
			"New session here",
			"Files",
		]);
		await page.keyboard.press("Escape");

		// the row of the sessions list, and its question
		await sidebar.getByRole("link", { name: /^Start/ }).click();
		const row = appFrame(page, "terminal")
			.getByRole("listitem")
			.filter({ hasText: "release" });
		await row.click({ button: "right", position: { x: 40, y: 10 } });
		await menu.getByRole("menuitem", { name: "Open in a new window" }).click();
		await expect(terminalWindow(page)).toHaveCount(2);
		await expect(tabsOf(page, 1)).toHaveText(["release"]);
	});

	test("a long press on a row opens its menu on the phone, without following the row", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		await newSession(page, "pocket");
		await page.getByRole("button", { name: "Back to Sessions" }).click();
		const link = appFrame(page, "terminal")
			.getByRole("region", { name: "Open" })
			.getByRole("link", { name: /pocket/ });
		const box = await link.boundingBox();
		if (!box) throw new Error("no row");
		// a finger that rests, then lifts
		const touch = await page.context().newCDPSession(page);
		await touch.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: [{ x: box.x + 10, y: box.y + box.height / 2 }],
		});
		await expect(page.getByRole("menu")).toBeVisible();
		await touch.send("Input.dispatchTouchEvent", {
			type: "touchEnd",
			touchPoints: [],
		});
		await expect(page.getByRole("menu")).toBeVisible();
		await expect(page).toHaveURL(/\/terminal\/sessions$/);
		await page.getByRole("menuitem", { name: "Rename…" }).tap();
		await expect(
			page.getByRole("dialog", { name: "Rename session" }),
		).toBeVisible();
	});

	test("the welcome screen offers New session, Files and VS Code; Files opens the Files app and VS Code says why it is off", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		await expect(
			tiles(page).getByRole("link", { name: /New session/ }),
		).toBeVisible();
		// the feature is not switched on here: the tile is disabled and names the way to switch it on
		const vscode = tiles(page).getByRole("button", { name: /VS Code/ });
		await expect(vscode).toHaveAttribute("aria-disabled", "true");
		await expect(vscode).toContainText("NEO_FEATURES");
		await tiles(page).getByRole("link", { name: /Files/ }).click();
		await expect(
			page
				.getByRole("region", { name: "Files", exact: true })
				.and(page.locator("section.wm-win")),
		).toBeVisible();
		await expect(terminalWindow(page)).toBeVisible();
	});

	test("the Terminal on the phone: a session hides the dock, Back shows the sessions and the dock again", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		await expect(phoneDock(page)).toBeVisible();
		await newSession(page, "pocket");
		// full screen: no dock, no navigation bar, the 14-key bar under the terminal
		await expect(phoneDock(page)).toBeHidden();
		await expect(page.locator(".nx-nav")).toHaveCount(0);
		await expect(
			page.getByRole("group", { name: "Terminal keys" }),
		).toBeVisible();
		await page.getByRole("button", { name: "Back to Sessions" }).click();
		await expect(tiles(page)).toBeVisible();
		await expect(phoneDock(page)).toBeVisible();
		await expect(
			appFrame(page, "terminal").getByText("pocket").first(),
		).toBeVisible();
	});

	// `stuck-vm` of the mock host lists its sessions once, when one is opened, and then says nothing more.
	test.describe("a computer that goes silent", () => {
		test.use({
			serverEnv: {
				NEO_FEATURES: "home,machines,terminal,terminal.vms,settings,desktop",
				NEO_MOCK_SLOW_TERMINAL: "1",
			},
		});

		/** Opens a session on it, waits for the line and closes the session from there; returns the page's address before. */
		async function closeFromCard(page: Page): Promise<string> {
			await gotoApp(page, "/terminal/sessions");
			await newSession(page, "alpha");
			await gotoApp(page, "/terminal/new?target=stuck-vm");
			const dialog = page.getByRole("dialog", { name: "New terminal session" });
			await dialog.getByLabel("Session name").fill("naps");
			await dialog
				.getByRole("button", { name: /^(Create|Start) session$/ })
				.click();
			await connected(page);
			const address = page.url();
			// neod asks every 30 s. The terminal is still connected: a line says it, and no card covers what is typed.
			const line = page
				.getByRole("status")
				.filter({ hasText: "Waiting for stuck-vm…" });
			await expect(line).toBeVisible({ timeout: 45_000 });
			await expect(page.getByRole("alertdialog")).toHaveCount(0);
			await line.getByRole("button", { name: "Close session" }).click();
			await expect(page).not.toHaveURL(address);
			await expect(line).toHaveCount(0);
			return address;
		}

		test("the line offers Close session, and the tab is gone", async ({
			page,
			server,
		}) => {
			test.slow();
			await firstRunSetup(page, server);
			await closeFromCard(page);
			await expect(barTabs(page)).toHaveCount(1);
			await expect(barTabs(page).first()).toContainText("alpha");
		});

		test("on the phone the line offers Close session, and the session is gone", async ({
			page,
			server,
		}) => {
			test.slow();
			await firstRunSetup(page, server);
			await closeFromCard(page);
			await gotoApp(page, "/terminal/sessions");
			await expect(
				appFrame(page, "terminal").getByText("alpha").first(),
			).toBeVisible();
			await expect(appFrame(page, "terminal").getByText("naps")).toHaveCount(0);
		});
	});
});
