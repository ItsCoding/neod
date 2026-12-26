import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, openFromDock } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Settings in the native shell (native UI A2): the sidebar of the window (the grouped list on the phone), Appearance & Dock,
// This device, the Backups entry that opens the Backups app, and the old address /settings/backups. Both projects unless
// a test says otherwise.
test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,machines,machines.backups,terminal,settings,settings.network,settings.storage,settings.backups,desktop",
	},
});

const root = (page: Page) => page.locator("html");

/** The window of an app on the desktop: a region of the window layer (pages have regions of their own). Its title is "App — Page". */
const win = (page: Page, name: string) =>
	page
		.getByRole("region", { name: new RegExp(`^${name}( — .+)?$`) })
		.and(page.locator("section.wm-win"));

/** Opens a section of Settings the way the device does it: a sidebar entry on the desktop, a row of the list on the phone. */
async function openSection(page: Page, isMobile: boolean, label: string) {
	const settings = appFrame(page, "settings");
	if (isMobile) {
		// the row whose title is exactly the label (the line under a title may name another section)
		await settings
			.locator(".lrow")
			.filter({ has: page.getByText(label, { exact: true }) })
			.click();
	} else {
		await settings.getByRole("link", { name: label, exact: true }).click();
	}
	return settings;
}

test("the sidebar lists the sections of Settings, with no strip of tabs, and Backups points out to its app", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "the sidebar is the desktop's");
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings");
	const settings = appFrame(page, "settings");
	// a new server has steps waiting: a wide window opens on their list
	await expect(
		settings.getByRole("heading", { name: "Finish setting up", level: 1 }),
	).toBeVisible();
	const nav = settings.getByRole("navigation", { name: "Settings sections" });
	await expect(nav.getByRole("link")).toHaveText([
		/^Finish setting up/,
		"Date, time & name",
		"Appearance & Dock",
		"This device",
		"Accountsoon",
		"Sign-in security",
		"Keys & tokens",
		"Names & DNS",
		"Tailscale",
		"Access by network",
		"Firewall & portssoon",
		"Virtual machinessoon",
		"Terminal & Claude Code",
		"Backups",
		"Disks",
		"File sharingsoon",
		"Boxes",
		"Notifications",
		"Power & servicessoon",
		"Logs & auditsoon",
		"Advanced",
		"About",
	]);
	// the network pages sit together under one title, not on tabs far apart
	await expect(
		nav.getByRole("group", { name: "Network & remote access" }),
	).toBeVisible();
	await expect(settings.getByRole("tablist")).toHaveCount(0);
	// the title bar keeps the app's name; the page has its own heading
	await expect(win(page, "Settings")).toBeVisible();
	await nav.getByRole("link", { name: "Keys & tokens" }).click();
	await expect(
		settings.getByRole("heading", { name: "Keys & tokens", level: 1 }),
	).toBeVisible();
	await expect(win(page, "Settings")).toHaveCount(1);
});

test("Settings opens its pages from the list on the phone and the bar goes back to it", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "the phone's list");
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings");
	const settings = appFrame(page, "settings");
	await expect(settings.getByText("Account & security")).toBeVisible();
	await openSection(page, true, "Keys & tokens");
	await expect(settings.getByText("Account & security")).toHaveCount(0);
	await settings.getByRole("button", { name: "Back to Settings" }).click();
	await expect(settings.getByText("Account & security")).toBeVisible();
	// the groups begin with General and end with System
	const hrefs = await settings
		.locator("[data-href]")
		.evaluateAll((rows) => rows.map((r) => r.getAttribute("data-href")));
	expect(hrefs.slice(0, 3)).toEqual([
		"/settings/datetime",
		"/settings/appearance",
		"/settings/device",
	]);
	expect(hrefs.slice(-6)).toEqual([
		"/settings/boxes",
		"/settings/notifications",
		"/settings/power",
		"/settings/logs",
		"/settings/advanced",
		"/settings/about",
	]);
});

test("Backups opens its own app from Settings, and Settings stays where it was", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings");
	const settings = await openSection(page, Boolean(isMobile), "Backups");
	const backups = appFrame(page, "backups");
	await expect(backups).toBeVisible();
	await expect(backups.getByTestId("bk-overview")).toBeVisible();
	if (!isMobile) {
		await expect(win(page, "Backups")).toBeVisible();
		await expect(win(page, "Settings")).toBeVisible();
		// one window per app
		await expect(settings).toBeVisible();
	}
});

test("desktop: the Backups app opens from the App Drawer with the sections of each backup feature", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "the App Drawer is the desktop's");
	await firstRunSetup(page, server);
	await page.goto("/desktop");
	await page
		.getByRole("toolbar", { name: "Dock" })
		.getByRole("button", { name: "App Drawer", exact: true })
		.click();
	await page
		.getByRole("dialog", { name: "App Drawer" })
		.getByRole("button", { name: /^Backups, / })
		.click();
	await expect(win(page, "Backups")).toBeVisible();
	const backups = appFrame(page, "backups");
	await expect(backups.getByTestId("bk-overview")).toBeVisible();
	// no strip of Settings sections and no way back to Settings: it is not a page of Settings any more
	await expect(backups.getByRole("tablist")).toHaveCount(0);
});

test("Appearance & Dock lists the phone dock with the Assistant pinned and Dock slots on Auto", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings");
	const settings = await openSection(
		page,
		Boolean(isMobile),
		"Appearance & Dock",
	);
	const dock = settings.getByRole("region", { name: "Phone dock" });
	await expect(dock.getByText("Assistant")).toBeVisible();
	await expect(dock.getByLabel("Dock slots")).toHaveValue("auto");
	await expect(dock.getByText(/At most \d+ apps can be pinned/)).toBeVisible();
	// a number of slots is kept: the next load shows it
	await dock.getByLabel("Dock slots").selectOption("6");
	await expect(dock.getByText("At most 5 apps can be pinned.")).toBeVisible();
	await page.waitForTimeout(600);
	await gotoApp(page, "/settings/appearance");
	await expect(
		appFrame(page, "settings")
			.getByRole("region", { name: "Phone dock" })
			.getByLabel("Dock slots"),
	).toHaveValue("6");
});

test("Appearance & Dock picks the theme: Light, then Auto follows the system, live", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await page.emulateMedia({ colorScheme: "dark" });
	await gotoApp(page, "/settings");
	const settings = await openSection(
		page,
		Boolean(isMobile),
		"Appearance & Dock",
	);
	const theme = settings.getByRole("group", { name: "Theme" }).first();
	await expect(theme.getByRole("button", { name: "Auto" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(root(page)).toHaveAttribute("data-theme", "dark");
	await theme.getByRole("button", { name: "Light" }).click();
	await expect(root(page)).toHaveAttribute("data-theme", "light");
	// Auto gives the choice back to the (dark) system, and follows it when it switches
	await theme.getByRole("button", { name: "Auto" }).click();
	await expect(root(page)).toHaveAttribute("data-theme", "dark");
	await page.emulateMedia({ colorScheme: "light" });
	await expect(root(page)).toHaveAttribute("data-theme", "light");
	await page.emulateMedia({ colorScheme: "dark" });
	await expect(root(page)).toHaveAttribute("data-theme", "dark");
	// Dark stays dark whatever the system says
	await theme.getByRole("button", { name: "Dark" }).click();
	await page.emulateMedia({ colorScheme: "light" });
	await expect(root(page)).toHaveAttribute("data-theme", "dark");
});

test("This device: install steps and Log out asks first; the theme and the version live elsewhere", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings");
	const settings = await openSection(page, Boolean(isMobile), "This device");
	// the card of this kind of device is open, the others open on a tap (the phone project is an iPhone or an Android)
	const iphone = settings.getByRole("region", { name: "Install on iPhone" });
	await expect(
		settings.getByRole("region", { name: /^Install on / }),
	).toHaveCount(3);
	const steps = iphone.getByRole("listitem").first();
	if (!(await steps.isVisible())) await iphone.locator("summary").click();
	await expect(iphone.getByRole("listitem")).toHaveCount(4);
	await expect(settings.getByRole("group", { name: "Theme" })).toHaveCount(0);
	await expect(settings.getByText("Version")).toHaveCount(0);
	// the keyboard shortcuts are the desktop's
	await expect(
		settings.getByRole("button", { name: "Keyboard shortcuts" }),
	).toHaveCount(isMobile ? 0 : 1);

	await settings.getByRole("button", { name: "Log out" }).click();
	const dialog = page.getByRole("dialog", { name: "Log out of neod?" });
	await expect(dialog).toBeVisible();
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toHaveCount(0);
	await settings.getByRole("button", { name: "Log out" }).click();
	await dialog.getByRole("button", { name: "Log out" }).click();
	await expect(page).toHaveURL(/\/login/);
});

test("desktop: Keyboard shortcuts on This device opens the shell's dialog", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "the shortcuts are the desktop's");
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/device");
	await appFrame(page, "settings")
		.getByRole("button", { name: "Keyboard shortcuts" })
		.click();
	await expect(
		page.getByRole("dialog", { name: /Keyboard shortcuts/ }),
	).toBeVisible();
});

test("the search finds a page of Settings under its old name", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/device");
	if (isMobile) {
		await openFromDock(page, "All apps");
		await page.getByRole("searchbox", { name: "Search apps" }).fill("system");
		await page.getByRole("button", { name: "About Settings" }).click();
	} else {
		await page.keyboard.press("ControlOrMeta+k");
		await page.getByRole("combobox", { name: /Search apps/ }).fill("system");
		await page.getByRole("option").filter({ hasText: "About" }).first().click();
	}
	// (the phone has its title in the bar, so the check is a card of the page)
	await expect(
		appFrame(page, "settings").getByRole("region", { name: "About neod" }),
	).toBeVisible();
});

test("on a 320 px phone the bar keeps the whole title, and the way back keeps its name", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "the phone's bar");
	await firstRunSetup(page, server);
	const settings = appFrame(page, "settings");
	const back = settings.getByRole("button", { name: "Back to Settings" });
	const title = settings.locator(".nx-nav-t");
	/** The word beside the chevron is inside the button, not on the line the button cuts off. */
	const labelShows = () =>
		back.evaluate((button) => {
			const label = button.querySelector("span") as HTMLElement;
			return (
				label.getBoundingClientRect().top <
				button.getBoundingClientRect().bottom - 1
			);
		});
	const titleFits = () =>
		title.evaluate((el) => el.scrollWidth <= el.clientWidth);

	await page.setViewportSize({ width: 320, height: 640 });
	await gotoApp(page, "/settings/terminal");
	await expect(title).toHaveText("Terminal & Claude Code");
	await expect.poll(titleFits).toBe(true);
	await expect.poll(labelShows).toBe(false);
	await expect(back).toBeVisible();

	// a bar with actions on the right is laid out as ever: the title stays clear of them. With a title longer than any
	// screen has and buttons with icons, which cannot shrink to make room for it
	const clear = await title.evaluate((el) => {
		const right = el.parentElement?.querySelector(".nx-nav-r") as HTMLElement;
		const text = el.textContent;
		el.textContent = "A much longer title than any screen has";
		right.innerHTML =
			'<button type="button" class="nx-nav-act"><svg class="i" width="22" height="22"></svg></button>'.repeat(
				3,
			);
		const first = right.firstElementChild as HTMLElement;
		const free =
			el.getBoundingClientRect().right <= first.getBoundingClientRect().left;
		right.innerHTML = "";
		el.textContent = text;
		return free;
	});
	expect(clear).toBe(true);

	// a short title leaves the word its room, and so does a wider phone
	await gotoApp(page, "/settings/about");
	await expect.poll(labelShows).toBe(true);
	await page.setViewportSize({ width: 390, height: 844 });
	await gotoApp(page, "/settings/terminal");
	await expect.poll(titleFits).toBe(true);
	await expect.poll(labelShows).toBe(true);
});
