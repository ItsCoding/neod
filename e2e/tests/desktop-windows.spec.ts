import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Snapping into layouts and several desktops, with a real pointer and a real layout engine (the units run in jsdom).

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,docker,desktop" },
});

test.beforeEach(({ isMobile }) => {
	test.skip(Boolean(isMobile), "desktop project only");
});

const dock = (page: Page) =>
	page.getByRole("toolbar", { name: "Dock", exact: true });
/** A Dock icon by app name; it may carry "on Desktop n". */
const dockIcon = (page: Page, name: string) =>
	dock(page).getByRole("button", {
		name: new RegExp(`^${name}(, on Desktop \\d)?$`),
	});
const desk = (page: Page, n: number) =>
	dock(page).getByRole("button", { name: new RegExp(`^Desktop ${n}: `) });
const appWin = (page: Page, app: string) =>
	page
		.locator("section.wm-win")
		.filter({ has: page.locator(`[data-app-frame="${app}"]`) });

async function box(locator: Locator) {
	const found = await locator.boundingBox();
	if (!found) throw new Error("element has no box");
	return found;
}

/** A desktop with the Settings and the Machines window on it and nothing else. */
async function openTwo(
	page: Page,
	server: Parameters<typeof firstRunSetup>[1],
) {
	await firstRunSetup(page, server);
	await page.goto("/desktop");
	const overview = appWin(page, "home");
	await overview.getByRole("button", { name: "Close" }).click();
	await expect(overview).toHaveCount(0);
	await dockIcon(page, "Machines").click();
	await expect(appWin(page, "machines")).toBeVisible();
	await dockIcon(page, "Settings").click();
	await expect(appWin(page, "settings")).toBeVisible();
	return {
		settings: appWin(page, "settings"),
		machines: appWin(page, "machines"),
	};
}

async function dragTo(page: Page, from: Locator, to: Locator) {
	const a = await box(from);
	const b = await box(to);
	await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
	await page.mouse.down();
	await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 });
	await page.mouse.up();
}

test("a layout is picked on the green button, the other window is offered for the free place, the border is shared, a reload keeps it", async ({
	page,
	server,
}) => {
	const { settings, machines } = await openTwo(page, server);
	const layer = await box(page.getByTestId("window-layer"));

	await settings.getByRole("button", { name: "Maximize" }).hover();
	const picker = page.getByRole("dialog", { name: /^Layouts for Settings/ });
	await picker.getByRole("button", { name: "Left half" }).first().click();
	await page
		.getByRole("dialog", { name: "Choose a window for: Right half" })
		.getByRole("button", { name: /^Machines/ })
		.click();

	const left = await box(settings);
	const right = await box(machines);
	expect(left.x).toBeCloseTo(layer.x, 0);
	expect(left.width).toBeCloseTo(layer.width / 2, 0);
	expect(right.x).toBeCloseTo(left.x + left.width, 0);
	expect(right.width).toBeCloseTo(left.width, 0);

	const border = page.getByRole("separator", { name: /^Border between/ });
	const at = await box(border);
	await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
	await page.mouse.down();
	await page.mouse.move(at.x + at.width / 2 + 120, at.y + at.height / 2, {
		steps: 8,
	});
	await page.mouse.up();
	await expect
		.poll(async () => (await box(settings)).width)
		.toBeCloseTo(left.width + 120, -1);
	const moved = await box(settings);
	expect((await box(machines)).x).toBeCloseTo(moved.x + moved.width, 0);

	// The layout is saved a moment later.
	await expect
		.poll(() =>
			page.evaluate(() => localStorage.getItem("neo-desktop:v2") ?? ""),
		)
		.toContain('"tile":{');
	await page.reload();
	await expect(appWin(page, "settings")).toBeVisible();
	await expect
		.poll(async () => (await box(appWin(page, "settings"))).width)
		.toBeCloseTo(moved.width, 0);
});

test("windows move between desktops by the Dock switcher and by the menus, a closed desktop keeps them, a reload too", async ({
	page,
	server,
}) => {
	const { settings, machines } = await openTwo(page, server);

	await dock(page).getByRole("button", { name: "All desktops" }).click();
	const overview = page.getByRole("dialog", { name: "All desktops" });
	await overview.getByRole("button", { name: "New desktop" }).click();
	await overview.getByRole("button", { name: "Done" }).click();
	await expect(overview).toHaveCount(0);
	await expect(desk(page, 2)).toHaveAccessibleName("Desktop 2: empty");

	// The title bar dropped on a number: the window goes, the view stays.
	const bar = settings.getByRole("toolbar").first();
	const from = await box(bar);
	const to = await box(desk(page, 2));
	await page.mouse.move(from.x + from.width * 0.62, from.y + from.height / 2);
	await page.mouse.down();
	await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, {
		steps: 12,
	});
	await page.mouse.up();
	await expect(settings).toBeHidden();
	await expect(machines).toBeVisible();
	await expect(desk(page, 1)).toHaveAttribute("aria-current", "true");

	// A Dock click follows the app's window.
	await dockIcon(page, "Settings").click();
	await expect(desk(page, 2)).toHaveAttribute("aria-current", "true");
	await expect(settings).toBeVisible();
	await expect(machines).toBeHidden();

	// The Dock icon dropped on a number.
	await dragTo(page, dockIcon(page, "Settings"), desk(page, 1));
	await expect(settings).toBeHidden();
	await expect(desk(page, 1)).toHaveAccessibleName(/Settings/);

	// The window menu.
	await desk(page, 1).click();
	await settings.getByRole("button", { name: "Window menu" }).click();
	await page.getByRole("menuitem", { name: "Move to Desktop 2" }).click();
	await expect(settings).toBeHidden();

	// The Dock icon's menu.
	await dockIcon(page, "Machines").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Move to Desktop 2" }).click();
	await expect(machines).toBeHidden();
	await expect(desk(page, 2)).toHaveAccessibleName(/Machines/);

	// Closing Desktop 2 moves both windows to the neighbour.
	await dock(page).getByRole("button", { name: "All desktops" }).click();
	await overview.getByRole("button", { name: /^Close Desktop 2/ }).click();
	await overview.getByRole("button", { name: "Done" }).click();
	await expect(settings).toBeVisible();
	await expect(machines).toBeVisible();
	await expect(desk(page, 2)).toHaveCount(0);

	// Two desktops and the shown one survive a reload.
	await dockIcon(page, "Settings").click();
	await settings.getByRole("button", { name: "Window menu" }).click();
	await page.getByRole("menuitem", { name: "Move to a new desktop" }).click();
	await desk(page, 2).click();
	await expect(settings).toBeVisible();
	await expect
		.poll(() =>
			page.evaluate(() => localStorage.getItem("neo-desktop:v2") ?? ""),
		)
		.toContain('"desk":1');
	await page.reload();
	await expect(desk(page, 2)).toHaveAttribute("aria-current", "true");
	await expect(appWin(page, "settings")).toBeVisible();
	await expect(appWin(page, "machines")).toBeHidden();

	// Alt + arrow changes the desktop; the address follows the focused window.
	await page.keyboard.press("Alt+ArrowLeft");
	await expect(desk(page, 1)).toHaveAttribute("aria-current", "true");
	await expect(appWin(page, "machines")).toBeVisible();
	await page.keyboard.press("Alt+ArrowUp");
	await expect(overview).toBeVisible();
	await page.keyboard.press("Alt+ArrowDown");
	await expect(overview).toHaveCount(0);
	await expect(page).toHaveURL(/\/machines$/);
});

test("a message over the Dock does not stop a drop on a desktop's number", async ({
	page,
	server,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const { settings } = await openTwo(page, server);
	await dock(page).getByRole("button", { name: "All desktops" }).click();
	const overview = page.getByRole("dialog", { name: "All desktops" });
	for (let i = 0; i < 7; i++)
		await overview.getByRole("button", { name: "New desktop" }).click();
	await overview.getByRole("button", { name: "Done" }).click();
	await dockIcon(page, "Machines").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Move to Desktop 2" }).click();
	// At this width the message lies over the last numbers.
	await expect(page.getByRole("button", { name: "Go there" })).toBeVisible();
	await dragTo(page, settings.getByRole("toolbar").first(), desk(page, 8));
	await expect(desk(page, 8)).toHaveAccessibleName(/Settings/);
});

/** Eight desktops through the overview. */
async function eightDesktops(page: Page) {
	await dock(page).getByRole("button", { name: "All desktops" }).click();
	const overview = page.getByRole("dialog", { name: "All desktops" });
	for (let i = 0; i < 7; i++)
		await overview.getByRole("button", { name: "New desktop" }).click();
	await overview.getByRole("button", { name: "Done" }).click();
	await expect(overview).toHaveCount(0);
}

/** Every desktop number and "All desktops" lies inside the screen. */
async function switcherOnScreen(page: Page) {
	const viewport = page.viewportSize() as { width: number; height: number };
	const buttons = [
		...(await dock(page).locator("[data-desk-drop]").all()),
		dock(page).getByRole("button", { name: "All desktops" }),
	];
	expect(buttons).toHaveLength(9);
	for (const button of buttons) {
		const b = await box(button);
		expect(b.x).toBeGreaterThanOrEqual(0);
		expect(b.y).toBeGreaterThanOrEqual(0);
		expect(b.x + b.width).toBeLessThanOrEqual(viewport.width);
		expect(b.y + b.height).toBeLessThanOrEqual(viewport.height);
		expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(16);
	}
}

test("with eight desktops the whole switcher is on screen in a side Dock, and takes a drop", async ({
	page,
	server,
}) => {
	const { settings } = await openTwo(page, server);
	await page.goto("/settings/appearance");
	await appWin(page, "settings")
		.getByRole("group", { name: "Dock position" })
		.getByRole("button", { name: "Left" })
		.click();
	await expect(page.locator(".wm-dock-left")).toBeVisible();
	await page.setViewportSize({ width: 1280, height: 720 });
	await eightDesktops(page);
	await switcherOnScreen(page);
	await dragTo(page, settings.getByRole("toolbar").first(), desk(page, 8));
	await expect(desk(page, 8)).toHaveAccessibleName(/Settings/);
});

test("with many minimised windows the whole switcher stays on screen in a bottom Dock", async ({
	page,
	server,
}) => {
	await page.setViewportSize({ width: 1280, height: 720 });
	await firstRunSetup(page, server);
	await page.goto("/desktop");
	await expect(dock(page)).toBeVisible();
	await page.evaluate(() => {
		const windows = Array.from({ length: 24 }, (_, i) => ({
			app: "terminal",
			key: `terminal:w${i}`,
			href: `/terminal?instance=w${i}`,
			svc: null,
			title: `Terminal ${i}`,
			bounds: { x: 40, y: 40, w: 600, h: 400 },
			state: "minimized",
			desk: 0,
		}));
		// The page writes its own layout on the way out: put ours in place after that.
		window.addEventListener("pagehide", () =>
			localStorage.setItem(
				"neo-desktop:v2",
				JSON.stringify({ v: 2, windows, desks: 8, desk: 0 }),
			),
		);
	});
	await page.reload();
	await expect(dock(page).locator(".dk.min")).toHaveCount(24);
	await switcherOnScreen(page);
});

test("after a click on a desktop's number the keyboard is in the window that looks focused", async ({
	page,
	server,
}) => {
	await openTwo(page, server);
	await dock(page).getByRole("button", { name: "All desktops" }).click();
	const overview = page.getByRole("dialog", { name: "All desktops" });
	await overview.getByRole("button", { name: "New desktop" }).click();
	// A click on empty space leaves Escape working.
	await overview.getByRole("heading", { name: "All desktops" }).click();
	await page.keyboard.press("Escape");
	await expect(overview).toHaveCount(0);
	await dockIcon(page, "Settings").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Move to Desktop 2" }).click();
	await desk(page, 2).click();
	const settings = appWin(page, "settings");
	await expect
		.poll(() => settings.evaluate((el) => el.contains(document.activeElement)))
		.toBe(true);
});

test("a terminal on another desktop can be typed into as soon as its number is clicked", async ({
	page,
	server,
}) => {
	await openTwo(page, server);
	await dockIcon(page, "Terminal").click();
	const terminal = appWin(page, "terminal");
	await terminal
		.getByRole("link", { name: /New session/ })
		.first()
		.click();
	await page.getByLabel("Session name").fill("work");
	await page.getByRole("button", { name: "Create session" }).click();
	await expect(terminal.locator(".trm-status")).toContainText("Controller");
	await dock(page).getByRole("button", { name: "All desktops" }).click();
	const overview = page.getByRole("dialog", { name: "All desktops" });
	await overview.getByRole("button", { name: "New desktop" }).click();
	await overview.getByRole("button", { name: "Done" }).click();
	await terminal.getByRole("button", { name: "Window menu" }).click();
	await page.getByRole("menuitem", { name: "Move to Desktop 2" }).click();
	// After a reload the terminal has never had the keyboard: it is out of sight from the start.
	await expect
		.poll(() =>
			page.evaluate(() => localStorage.getItem("neo-desktop:v2") ?? ""),
		)
		.toMatch(/"desks":2/);
	await page.reload();
	await expect(terminal.locator(".trm-status")).toContainText("Controller");
	await desk(page, 2).click();
	await page.keyboard.type("echo there");
	await page.keyboard.press("Enter");
	await expect(
		terminal.locator(".xterm-rows > div").filter({ hasText: /^there\s*$/ }),
	).toHaveCount(1);
	// Not one letter acted as a desktop shortcut.
	await expect(page.locator("section.wm-win")).toHaveCount(3);
});

// The Dock shows itself while a window is carried; it stands 10 px off the edge, so the 8 px snap strip stays free.
test("a hiding Dock that shows itself during a drag leaves the bottom edge to snapping", async ({
	page,
	server,
}) => {
	await page.setViewportSize({ width: 1720, height: 1000 });
	const { settings } = await openTwo(page, server);
	await page.goto("/settings/appearance");
	await settings
		.getByRole("switch", { name: "Hide the Dock automatically" })
		.press("Space");
	await expect(dock(page)).toHaveAttribute("data-autohide", "true");
	const bar = await box(settings.getByRole("toolbar").first());
	await page.mouse.move(bar.x + bar.width * 0.62, bar.y + 10);
	await page.mouse.down();
	await page.mouse.move(860, 994, { steps: 8 });
	await expect(dock(page)).toHaveAttribute("data-drag", "true");
	await expect(page.getByTestId("snap-preview")).toBeVisible();
	await page.mouse.up();
	// The middle third.
	await expect
		.poll(async () => (await box(settings)).x)
		.toBeCloseTo(1720 / 3, -1);
});

test("a terminal keeps the keyboard when a chord offers the other windows: typing goes on and closes the offer", async ({
	page,
	server,
}) => {
	const { settings } = await openTwo(page, server);
	await dockIcon(page, "Terminal").click();
	const terminal = appWin(page, "terminal");
	await terminal
		.getByRole("link", { name: /New session/ })
		.first()
		.click();
	await page.getByLabel("Session name").fill("work");
	await page.getByRole("button", { name: "Create session" }).click();
	await expect(terminal.locator(".trm-status")).toContainText("Controller");
	await page.keyboard.press("Alt+Shift+ArrowLeft");
	await expect(terminal).toHaveAttribute("data-state", "tiled");
	const offer = page.getByRole("dialog", { name: /^Choose a window/ });
	await expect(offer).toBeVisible();
	await page.keyboard.type("echo on");
	await expect(offer).toHaveCount(0);
	await page.keyboard.press("Enter");
	await expect(
		terminal.locator(".xterm-rows > div").filter({ hasText: /^on\s*$/ }),
	).toHaveCount(1);
	await expect(settings).toHaveAttribute("data-state", "normal");
});
