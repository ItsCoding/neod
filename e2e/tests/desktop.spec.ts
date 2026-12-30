import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The desktop view: the window manager (M2) and the built-in apps in windows (M3) on the mock host.
// Desktop project only: the phone project has its own check at the end (the "larger screen" card).

// The `desktop` feature is opt-in (not in the installer default), so the mock server builds it explicitly.
const FEATURES = "home,machines,terminal,settings,docker,desktop";
test.use({ serverEnv: { NEO_FEATURES: FEATURES } });

test.beforeEach(({ isMobile }, testInfo) => {
	// Everything but the phone shell's entry (a narrow viewport, no `desktop` feature) is desktop-only.
	test.skip(
		Boolean(isMobile) && !/phone shell|native shell/.test(testInfo.title),
		"desktop project only",
	);
});

/**
 * Signs in and opens the desktop. The shell opens the start app (the Overview) in a window, and the window manager scenarios want
 * a bare desktop: the window is closed again, unless the test is about the start app (`keepStart`) or opens a deep link (which
 * the start app does not accompany).
 */
async function openDesktop(
	page: Page,
	server: Parameters<typeof firstRunSetup>[1],
	deepLink?: string,
	opts: { keepStart?: boolean } = {},
) {
	await firstRunSetup(page, server);
	if (deepLink) {
		// Setup landed in the shell, on the Overview, and the layout keeps it: closed, so the link's window is the only one.
		await closeStartWindow(page);
		await expect
			.poll(() =>
				page.evaluate(() => localStorage.getItem("neo-desktop:v2") ?? ""),
			)
			.not.toContain('"app":"home"');
	}
	await page.goto(deepLink ? `/desktop?open=${deepLink}` : "/desktop");
	await expect(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
	if (deepLink || opts.keepStart) return;
	await closeStartWindow(page);
}

/** Closes the Overview window of the start app. */
async function closeStartWindow(page: Page) {
	const overview = page
		.locator("section.wm-win")
		.filter({ has: page.locator('[data-app-frame="home"]') });
	await expect(overview).toBeVisible();
	await overview.getByRole("button", { name: "Close" }).click();
	await expect(overview).toHaveCount(0);
}

/** The Dock itself: "exact", since a window titled "Settings — Appearance & Dock" has window controls whose name contains the word. */
const dock = (page: Page) =>
	page.getByRole("toolbar", { name: "Dock", exact: true });
const dockItem = (page: Page, name: string) =>
	dock(page).getByRole("button", { name, exact: true });
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The window called `name`: a region of the window layer (pages have regions of their own, some with the same name). A window
 * of a page app is titled "App — Page" (P-47): `name` is the app ("Settings", which then also names "Settings — Appearance & Dock")
 * or the page ("dev-debian-01", which names "Machines — dev-debian-01").
 */
const win = (page: Page, name: string) =>
	page
		.getByRole("region", {
			name: new RegExp(
				`^(?:${escaped(name)} — .+|(?:.+ — )?${escaped(name)})$`,
			),
		})
		.and(page.locator("section.wm-win"));

/** The window of a native app, whatever screen it shows (its title is the screen's): found by the app frame it holds. */
const appWin = (page: Page, app: string) =>
	page
		.locator("section.wm-win")
		.filter({ has: page.locator(`[data-app-frame="${app}"]`) });

async function openApp(page: Page, name: string) {
	await dockItem(page, name).click();
	await expect(win(page, name)).toBeVisible();
	return win(page, name);
}

async function box(locator: Locator) {
	const found = await locator.boundingBox();
	if (!found) throw new Error("element has no box");
	return found;
}

/** The area windows maximize to: the window layer minus the Dock edge. */
async function workArea(page: Page) {
	const layer = await box(page.getByTestId("window-layer"));
	const dockBox = await box(dock(page));
	// Bottom Dock: windows maximize above its 88 px edge (52 px icons plus padding and margin).
	return {
		x: layer.x,
		y: layer.y,
		w: layer.width,
		h: layer.height - 88,
		dockTop: dockBox.y,
	};
}

/** Drags the title bar of `name` by (dx, dy) in small steps, optionally ending at an absolute point instead. */
async function dragTitle(
	page: Page,
	name: string,
	to: { dx: number; dy: number } | { x: number; y: number },
	opts: { release?: boolean } = {},
) {
	const bar = await box(win(page, name).getByRole("toolbar").first());
	const from = { x: bar.x + bar.width * 0.62, y: bar.y + bar.height / 2 };
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	const target = "dx" in to ? { x: from.x + to.dx, y: from.y + to.dy } : to;
	await page.mouse.move(target.x, target.y, { steps: 12 });
	if (opts.release !== false) await page.mouse.up();
	return { from, target };
}

// Settings (900 x 620, at least 420 wide) is the plain window of the window manager tests: static content, no streams.
const SETTINGS = { width: 900, minWidth: 420 };

test("the desktop shows the menu bar, the Dock with the built-in apps and the start app's window", async ({
	page,
	server,
}) => {
	await openDesktop(page, server, undefined, { keepStart: true });
	const names = await dock(page)
		.getByRole("button")
		.evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
	expect(names).toEqual([
		"Machines",
		"Docker",
		"App Store",
		"Terminal",
		"Settings",
		// the running start app, which is not pinned
		"Overview",
		"App Drawer",
		"Search",
		// with one desktop the switcher is just this button
		"All desktops",
	]);
	// Open at start: the Overview, in one window (the only one).
	await expect(win(page, "Overview")).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(1);
	await expect(page.locator(".wm-clock")).toBeVisible();
	await expect(page.getByRole("button", { name: "neod menu" })).toBeVisible();
	// The host and its load are in the menu bar's status items.
	await expect(page.getByRole("status", { name: /^Host / })).toBeVisible();
});

test("apps open from the Dock, a single-instance app focuses instead of duplicating, the running dot shows", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Settings");
	await expect(dockItem(page, "Settings")).toHaveClass(/run/);
	await expect(dockItem(page, "Settings")).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await openApp(page, "Machines");
	await expect(dockItem(page, "Settings")).toHaveAttribute(
		"aria-pressed",
		"false",
	);
	// A click on Settings focuses its existing window (no second one).
	await dockItem(page, "Settings").click();
	await expect(win(page, "Settings")).toHaveCount(1);
	await expect(dockItem(page, "Settings")).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	// The menu bar follows the focused window.
	await expect(
		page
			.getByRole("toolbar", { name: "Menu bar" })
			.getByRole("button", { name: "Settings" }),
	).toBeVisible();
});

test("a window drags by its title bar; it cannot leave the screen", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openApp(page, "Settings");
	const before = await box(settings);
	await dragTitle(page, "Settings", { dx: 210, dy: 90 });
	const after = await box(settings);
	expect(Math.round(after.x - before.x)).toBe(210);
	expect(Math.round(after.y - before.y)).toBe(90);
	expect(Math.round(after.width)).toBe(Math.round(before.width));

	// Far outside the screen: at least 48 px of the window and its whole title bar stay reachable.
	const viewport = page.viewportSize();
	if (!viewport) throw new Error("no viewport");
	await dragTitle(page, "Settings", { dx: 3000, dy: 3000 }, { release: false });
	await page.mouse.move(viewport.width - 4, viewport.height - 4, { steps: 3 });
	await page.mouse.up();
	const far = await box(settings);
	expect(far.x).toBeLessThanOrEqual(viewport.width - 48);
	expect(far.y + 38).toBeLessThanOrEqual(viewport.height);
	// The drop point is at the bottom right corner: that is a quarter snap, so the window is tiled, not lost.
	expect(await win(page, "Settings").getAttribute("data-state")).toMatch(
		/tiled|normal/,
	);
});

test("dragging works across an iframe-sized body: the pointer keeps the drag while it leaves the window", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Settings");
	const before = await box(win(page, "Settings"));
	await dragTitle(page, "Settings", { dx: 5, dy: 150 }, { release: false });
	// While dragging, the desktop root marks it so embedded frames ignore the pointer.
	await expect(page.locator(".wm-desktop.wm-dragging")).toHaveCount(1);
	await page.mouse.up();
	await expect(page.locator(".wm-desktop.wm-dragging")).toHaveCount(0);
	const after = await box(win(page, "Settings"));
	expect(after.y).toBeGreaterThan(before.y + 100);
});

test("a window resizes from its corner and from an edge, never below its minimum", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openApp(page, "Settings");
	const before = await box(settings);
	const corner = await box(settings.locator("[data-edge=se]"));
	await page.mouse.move(
		corner.x + corner.width / 2,
		corner.y + corner.height / 2,
	);
	await page.mouse.down();
	await page.mouse.move(
		corner.x + corner.width / 2 + 130,
		corner.y + corner.height / 2 + 70,
		{ steps: 10 },
	);
	await page.mouse.up();
	const grown = await box(settings);
	expect(Math.round(grown.width - before.width)).toBe(130);
	expect(Math.round(grown.height - before.height)).toBe(70);
	expect(Math.round(grown.x)).toBe(Math.round(before.x));

	// West edge: the right edge stays, the left moves; a huge drag stops at the minimum width.
	const west = await box(settings.locator("[data-edge=w]"));
	await page.mouse.move(west.x + west.width / 2, west.y + west.height / 2);
	await page.mouse.down();
	await page.mouse.move(west.x + 2000, west.y + west.height / 2, { steps: 8 });
	await page.mouse.up();
	const narrow = await box(settings);
	expect(Math.round(narrow.width)).toBe(SETTINGS.minWidth);
	expect(Math.round(narrow.x + narrow.width)).toBe(
		Math.round(grown.x + grown.width),
	);
});

test("dragging to an edge tiles with a preview; to the top it maximizes; to a corner it takes a quarter", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openApp(page, "Settings");
	const area = await workArea(page);

	await dragTitle(
		page,
		"Settings",
		{ x: area.x + 2, y: area.y + 300 },
		{ release: false },
	);
	const preview = page.getByTestId("snap-preview");
	await expect(preview).toBeVisible();
	const previewBox = await box(preview);
	expect(Math.round(previewBox.width)).toBe(Math.round(area.w / 2));
	await page.mouse.up();
	await expect(preview).toHaveCount(0);
	await expect(settings).toHaveAttribute("data-state", "tiled");
	const left = await box(settings);
	expect(Math.round(left.x)).toBe(Math.round(area.x));
	expect(Math.round(left.width)).toBe(Math.round(area.w / 2));
	expect(Math.round(left.height)).toBe(Math.round(area.h));

	// Picking a tiled window up gives back its normal size.
	await dragTitle(page, "Settings", { dx: 400, dy: 160 });
	await expect(settings).toHaveAttribute("data-state", "normal");
	const normal = await box(settings);
	expect(Math.round(normal.width)).toBe(SETTINGS.width);

	// Top edge: maximize.
	await dragTitle(page, "Settings", {
		x: area.x + area.w / 2,
		y: area.y + 1,
	});
	await expect(settings).toHaveAttribute("data-state", "maximized");
	const max = await box(settings);
	expect(Math.round(max.width)).toBe(Math.round(area.w));
	expect(Math.round(max.height)).toBe(Math.round(area.h));

	// Top right corner: a quarter.
	await dragTitle(page, "Settings", {
		x: area.x + area.w - 2,
		y: area.y + 4,
	});
	await expect(settings).toHaveAttribute("data-state", "tiled");
	const quarter = await box(settings);
	expect(Math.round(quarter.width)).toBe(Math.round(area.w / 2));
	expect(Math.round(quarter.height)).toBe(Math.round(area.h / 2));
	expect(Math.round(quarter.x)).toBe(Math.round(area.x + area.w / 2));
});

test("keyboard chords tile, maximize, restore, minimize and close the focused window", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openApp(page, "Settings");
	const original = await box(settings);
	const area = await workArea(page);

	await page.keyboard.press("Alt+Shift+ArrowLeft");
	await expect(settings).toHaveAttribute("data-state", "tiled");
	expect(Math.round((await box(settings)).width)).toBe(Math.round(area.w / 2));
	await page.keyboard.press("Alt+Shift+ArrowRight");
	const right = await box(settings);
	expect(Math.round(right.x)).toBe(Math.round(area.x + area.w / 2));

	await page.keyboard.press("Alt+Shift+ArrowUp");
	await expect(settings).toHaveAttribute("data-state", "maximized");
	await page.keyboard.press("Alt+Shift+ArrowUp");
	await expect(settings).toHaveAttribute("data-state", "normal");
	const restored = await box(settings);
	expect(Math.round(restored.x)).toBe(Math.round(original.x));
	expect(Math.round(restored.width)).toBe(Math.round(original.width));

	await page.keyboard.press("Alt+Shift+KeyM");
	await expect(settings).toBeHidden();
	const restore = dock(page).getByRole("button", { name: /^Restore Settings/ });
	await expect(restore).toBeVisible();
	await restore.click();
	await expect(settings).toBeVisible();

	await page.keyboard.press("Alt+Shift+KeyW");
	await expect(win(page, "Settings")).toHaveCount(0);
	await expect(dockItem(page, "Settings")).not.toHaveClass(/run/);
});

test("maximize and restore through the traffic lights and a title bar double click", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openApp(page, "Settings");
	const original = await box(settings);
	const area = await workArea(page);
	await settings.getByRole("button", { name: "Maximize" }).click();
	await expect(settings).toHaveAttribute("data-state", "maximized");
	const max = await box(settings);
	expect(Math.round(max.width)).toBe(Math.round(area.w));
	expect(Math.round(max.y)).toBe(Math.round(area.y));
	// The resize handles are gone and the button now says Restore.
	await expect(settings.locator(".wm-rz")).toHaveCount(0);
	await settings.getByRole("button", { name: "Restore" }).click();
	await expect(settings).toHaveAttribute("data-state", "normal");
	expect(await box(settings)).toEqual(original);

	const bar = await box(settings.getByRole("toolbar").first());
	await page.mouse.dblclick(bar.x + bar.width * 0.62, bar.y + bar.height / 2);
	await expect(settings).toHaveAttribute("data-state", "maximized");
	const bar2 = await box(settings.getByRole("toolbar").first());
	await page.mouse.dblclick(
		bar2.x + bar2.width * 0.62,
		bar2.y + bar2.height / 2,
	);
	await expect(settings).toHaveAttribute("data-state", "normal");
});

/** The New machine wizard in its own window, over the Machines window; types a name on the Hardware step. */
async function startMachineWizard(page: Page) {
	const machines = await openApp(page, "Machines");
	await machines.getByRole("link", { name: "New machine" }).first().click();
	const wizard = win(page, "New machine");
	await expect(wizard).toBeVisible();
	await wizard.getByRole("button", { name: "Next" }).click();
	await wizard.getByRole("button", { name: "Next" }).click();
	return { machines, wizard };
}

test("minimize goes to the Dock, keeps the window state, and restores from there", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const { wizard } = await startMachineWizard(page);
	const name = wizard.getByLabel("Name", { exact: true });
	await name.fill("typed-before-minimize");

	await wizard.getByRole("button", { name: "Minimize" }).click();
	// Hidden: out of the layout and the accessibility tree, but still in the DOM and mounted.
	await expect(win(page, "New machine")).toHaveCount(0);
	await expect(page.locator("[data-wm-id][hidden]")).toHaveCount(1);
	const restore = dock(page).getByRole("button", {
		name: /^Restore (Machines — )?New machine/,
	});
	await expect(restore).toBeVisible();
	await restore.click();
	await expect(wizard).toBeVisible();
	await expect(name).toHaveValue("typed-before-minimize");
	await expect(
		page.getByRole("button", { name: /^Restore (Machines — )?New machine/ }),
	).toHaveCount(0);
});

test("pressing a background window raises it above the others", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Settings");
	await openApp(page, "Machines");
	const z = async (name: string) =>
		Number(await win(page, name).evaluate((el) => getComputedStyle(el).zIndex));
	expect(await z("Machines")).toBeGreaterThan(await z("Settings"));
	// Windows cascade by 28 px, so the Settings title bar is partly uncovered.
	const bar = await box(win(page, "Settings").getByRole("toolbar").first());
	await page.mouse.click(bar.x + bar.width * 0.62, bar.y + 8);
	expect(await z("Settings")).toBeGreaterThan(await z("Machines"));
	await expect(win(page, "Settings")).toHaveClass(/is-focus/);
	await expect(win(page, "Machines")).not.toHaveClass(/is-focus/);
});

test("the window body scrolls, and the pages' sticky offsets are the window's own", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const machines = await openApp(page, "Machines");
	// Shrink the window until the list does not fit: the south edge up to the minimum height.
	const south = await box(machines.locator("[data-edge=s]"));
	await page.mouse.move(south.x + south.width / 2, south.y + south.height / 2);
	await page.mouse.down();
	await page.mouse.move(south.x + south.width / 2, south.y - 600, { steps: 8 });
	await page.mouse.up();
	// The Machines window has a sidebar: its main column scrolls on its own, the body around the two does not.
	const body = machines.locator(".wm-body");
	const main = machines.locator(".nx-main");
	await main.hover();
	await page.mouse.wheel(0, 600);
	await expect
		.poll(() => main.evaluate((el) => el.scrollTop))
		.toBeGreaterThan(20);
	// Pages used to offset their sticky parts by the classic header's height (`--head-h`); there is no such header any more, so
	// no offset variable is left, and what sticks in the window sticks to its own top edge (a few pixels of breathing room at most).
	expect(
		await body.evaluate((el) =>
			getComputedStyle(el).getPropertyValue("--head-h"),
		),
	).toBe("");
	const tops = await body.evaluate((el) =>
		[...el.querySelectorAll("*")]
			.map((node) => getComputedStyle(node))
			.filter((style) => style.position === "sticky")
			.map((style) => Number.parseFloat(style.top))
			.filter((top) => Number.isFinite(top)),
	);
	for (const top of tops) expect(top).toBeLessThanOrEqual(12);
	// And the page itself does not scroll under the desktop.
	expect(await page.evaluate(() => document.scrollingElement?.scrollTop)).toBe(
		0,
	);
});

test("the launcher opens with the shortcut, filters, and opens an app", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await page.keyboard.press("ControlOrMeta+k");
	const input = page.getByRole("combobox", { name: /Search apps/ });
	await expect(input).toBeFocused();
	await input.fill("virtual");
	await page.keyboard.press("Enter");
	await expect(win(page, "Machines")).toBeVisible();
	await expect(input).toHaveCount(0);

	// An app's action is in the launcher too: "New machine" opens the wizard window.
	await page.keyboard.press("ControlOrMeta+k");
	await page.getByRole("combobox", { name: /Search apps/ }).fill("new machine");
	await page.keyboard.press("Enter");
	await expect(win(page, "New machine")).toBeVisible();

	// The menu bar search button does the same, and Escape closes it.
	await page
		.getByRole("toolbar", { name: "Menu bar" })
		.getByRole("button", { name: "Search" })
		.click();
	await expect(
		page.getByRole("combobox", { name: /Search apps/ }),
	).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("combobox", { name: /Search apps/ })).toHaveCount(
		0,
	);
});

test("Alt+backquote cycles through the windows", async ({ page, server }) => {
	await openDesktop(page, server);
	await openApp(page, "Settings");
	await openApp(page, "Machines");
	await page.keyboard.press("Alt+Backquote");
	await expect(win(page, "Settings")).toHaveClass(/is-focus/);
	await page.keyboard.press("Alt+Backquote");
	await expect(win(page, "Machines")).toHaveClass(/is-focus/);
});

test("the menu bar's Window menu lists windows and tiles the focused one", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Settings");
	await page.getByRole("button", { name: "Window", exact: true }).click();
	await page.getByRole("menuitem", { name: /^Left half/ }).click();
	await expect(win(page, "Settings")).toHaveAttribute("data-state", "tiled");
});

test("new windows open wholly above the Dock and below the menu bar, however many are open (P-42)", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const names = ["Machines", "Docker", "Settings", "Terminal"];
	const area = await workArea(page);
	const menuBar = await box(page.getByRole("toolbar", { name: "Menu bar" }));
	for (const name of names) {
		await openApp(page, name);
		const bounds = await box(win(page, name));
		expect(bounds.y, `${name} top`).toBeGreaterThanOrEqual(
			menuBar.y + menuBar.height - 1,
		);
		expect(bounds.y + bounds.height, `${name} bottom`).toBeLessThanOrEqual(
			area.dockTop + 1,
		);
		expect(bounds.x, `${name} left`).toBeGreaterThanOrEqual(0);
		expect(bounds.x + bounds.width, `${name} right`).toBeLessThanOrEqual(
			(page.viewportSize()?.width ?? 1440) + 1,
		);
	}
});

test("the Window menu closes every window, or every one but the one in front (P-42)", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	for (const name of ["Machines", "Docker", "Settings"])
		await openApp(page, name);
	const windows = page.locator("section.wm-win");
	await expect(windows).toHaveCount(3);

	await page.getByRole("button", { name: "Window", exact: true }).click();
	await page.getByRole("menuitem", { name: "Close others" }).click();
	await expect(windows).toHaveCount(1);
	// the one in front is the one that stays
	await expect(win(page, "Settings")).toBeVisible();

	await openApp(page, "Machines");
	await page.getByRole("button", { name: "Window", exact: true }).click();
	await page.getByRole("menuitem", { name: "Close all" }).click();
	await expect(windows).toHaveCount(0);
	await page.getByRole("button", { name: "Window", exact: true }).click();
	await expect(
		page.getByRole("menuitem", { name: "Close all" }),
	).toHaveAttribute("aria-disabled", "true");
});

test("a window is titled 'App — Page' in its title bar and the Window menu, and the palette finds a page of Settings (P-47, P-48)", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Settings");
	await expect(win(page, "Settings")).toHaveAccessibleName(/^Settings — .+/);
	await page.getByRole("button", { name: "Window", exact: true }).click();
	await expect(
		page.getByRole("menuitem", { name: /^Settings — .+/ }),
	).toBeVisible();
	await page.keyboard.press("Escape");
	// "/" is typing, not a shortcut, while a menu is open: the menu is gone before the key is pressed
	await expect(page.getByRole("menu")).toHaveCount(0);

	await page.keyboard.press("/");
	await page.getByRole("combobox").fill("access by network");
	const hit = page.getByRole("option").filter({ hasText: "Settings" }).first();
	await expect(hit).toContainText("Access by network");
	await page.keyboard.press("Enter");
	await expect(win(page, "Settings")).toHaveAccessibleName(
		"Settings — Access by network",
	);
});

test("closing a wizard with input asks first (close guard) inside its window, the Dock context menu pins and unpins", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const { wizard } = await startMachineWizard(page);
	// The page asks through a dialog inside the window; the rest of the desktop stays usable meanwhile.
	await wizard.getByRole("button", { name: "Close", exact: true }).click();
	const ask = wizard.getByRole("dialog", { name: "Close this window?" });
	await expect(ask).toBeVisible();
	await expect(dockItem(page, "Machines")).toBeEnabled();
	await ask.getByRole("button", { name: "Keep open" }).click();
	await expect(ask).toHaveCount(0);
	await expect(wizard).toBeVisible();
	await wizard.getByRole("button", { name: "Close", exact: true }).click();
	await wizard.getByRole("button", { name: "Close anyway" }).click();
	await expect(win(page, "New machine")).toHaveCount(0);

	await dockItem(page, "Docker").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Remove from Dock" }).click();
	await expect(dockItem(page, "Docker")).toHaveCount(0);
});

test("a window's dialog stays inside its content area, is modal to that window only, and the title bar still moves the window", async ({
	page,
	server,
}) => {
	await openDesktop(page, server, "/machines/dev-debian-01");
	const machine = win(page, "dev-debian-01");
	await expect(machine).toBeVisible();
	await openApp(page, "Settings");
	// Out of the way, so the machine window raised below does not cover it.
	await dragTitle(page, "Settings", { dx: 700, dy: 0 });
	await machine.locator(".wm-bar").click({ position: { x: 200, y: 8 } });
	await machine
		.getByRole("button", { name: "More actions for dev-debian-01" })
		.click();
	await page.getByRole("menuitem", { name: /Rename/ }).click();
	const dialog = machine.getByRole("dialog");
	await expect(dialog).toBeVisible();
	const frame = await box(machine);
	const dlg = await box(dialog);
	expect(dlg.x).toBeGreaterThanOrEqual(frame.x);
	expect(dlg.y).toBeGreaterThanOrEqual(frame.y + 38);
	expect(dlg.x + dlg.width).toBeLessThanOrEqual(frame.x + frame.width);
	expect(dlg.y + dlg.height).toBeLessThanOrEqual(frame.y + frame.height);
	// Not modal to the desktop: the other window works.
	await win(page, "Settings")
		.getByRole("heading", { name: "Finish setting up", level: 1 })
		.click();
	await expect(win(page, "Settings")).toHaveClass(/is-focus/);
	// Back in the machine window the dialog still holds the focus; the title bar moves the window.
	const before = await box(machine);
	await dragTitle(page, "dev-debian-01", { dx: 60, dy: 40 });
	const moved = await box(machine);
	expect(Math.round(moved.x - before.x)).toBe(60);
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(machine).toBeVisible();
});

test("reload restores the layout: positions, tile, minimized windows and pins", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Settings");
	await openApp(page, "Docker");
	await openApp(page, "Machines");
	await dragTitle(page, "Settings", { dx: 160, dy: 60 });
	const moved = await box(win(page, "Settings"));
	await page.keyboard.press("Alt+Shift+ArrowRight"); // tiles the focused window (Settings was dragged last)
	await expect(win(page, "Settings")).toHaveAttribute("data-state", "tiled");
	const tiled = await box(win(page, "Settings"));
	expect(tiled.x).not.toBe(moved.x);
	// The other windows are offered for the free half; Escape leaves it empty.
	const offer = page.getByRole("dialog", { name: /^Choose a window/ });
	await expect(offer).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(offer).toHaveCount(0);
	await win(page, "Docker").getByRole("button", { name: "Minimize" }).click();
	await dockItem(page, "Settings").click({ button: "right" });
	await page.keyboard.press("Escape");

	await page.reload();
	await expect(dock(page)).toBeVisible();
	await expect(win(page, "Settings")).toHaveAttribute("data-state", "tiled");
	expect(await box(win(page, "Settings"))).toEqual(tiled);
	await expect(win(page, "Machines")).toBeVisible();
	// The minimized window comes back as chrome only: its content is not mounted before the first restore.
	await expect(win(page, "Docker")).toHaveCount(0);
	await expect(page.locator("[data-wm-id][hidden] .wm-body *")).toHaveCount(0);
	await dockItem(page, "Restore Docker").click();
	// (the title is the window's, not a page heading: the app's frame is what comes back)
	await expect(
		win(page, "Docker").locator('[data-app-frame="docker"]'),
	).toBeVisible();
	// The window that was on top before the reload is still on top.
	await expect(win(page, "Docker")).toHaveClass(/is-focus/);
});

test("a layout that does not validate is ignored: the desktop starts with the start app only", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.evaluate(() =>
		localStorage.setItem(
			"neo-desktop:v2",
			'{"v":1,"windows":[{"app":"machines","state":"floating"}]}',
		),
	);
	await page.goto("/desktop");
	await expect(dock(page)).toBeVisible();
	await expect(win(page, "Overview")).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(1);
});

test("shrinking the browser window pulls windows back inside", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Settings");
	await dragTitle(page, "Settings", { dx: 400, dy: 100 });
	await page.setViewportSize({ width: 900, height: 600 });
	await expect
		.poll(async () => (await box(win(page, "Settings"))).x)
		.toBeLessThanOrEqual(900 - 48);
	const b = await box(win(page, "Settings"));
	expect(b.y + 38).toBeLessThanOrEqual(600);
});

test("keyboard move: the window menu starts Move, the arrow keys move it, Enter ends", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openApp(page, "Settings");
	const before = await box(settings);
	await settings.getByRole("button", { name: "Window menu" }).click();
	await page.getByRole("menuitem", { name: "Move", exact: true }).click();
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("Shift+ArrowDown");
	await page.keyboard.press("Enter");
	const after = await box(settings);
	expect(Math.round(after.x - before.x)).toBe(16);
	expect(Math.round(after.y - before.y)).toBe(64);
});

// ---- M3: the built-in apps in windows ----

test("the Settings app embeds the classic settings pages; its sections stay in the one window", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openApp(page, "Settings");
	// `/settings` goes to the setup list while a step waits, as on this new server (a REPLACE inside the window).
	await expect(
		settings.getByRole("heading", { name: "Finish setting up", level: 1 }),
	).toBeVisible();
	// The address bar names the page of the front window.
	await expect(page).toHaveURL(/\/settings\/setup$/);
	await expect(win(page, "Settings")).toHaveCount(1);
});

test("a machine opens in the one Machines window, from the list and from the sidebar; tabs stay inside it; the page is never reloaded", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Machines");
	const machines = appWin(page, "machines");
	await page.evaluate(() => {
		(window as unknown as { __kept: number }).__kept = 1;
	});
	const row = machines.getByRole("row", { name: /dev-debian-01/ });
	await row.getByText("dev-debian-01").first().click();
	await expect(
		machines.getByRole("heading", { level: 1, name: "dev-debian-01" }),
	).toBeVisible();
	// No second window: the machine is a screen of the app.
	await expect(page.locator("section.wm-win")).toHaveCount(1);
	await expect(machines).toHaveClass(/is-focus/);

	// Another machine from the sidebar is the same window again.
	await machines
		.getByRole("navigation", { name: "Machines sections" })
		.getByRole("link", { name: /win11-desktop/ })
		.click();
	await expect(
		machines.getByRole("heading", { level: 1, name: "win11-desktop" }),
	).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(1);

	// A tab of the machine navigates inside the window.
	await machines.getByRole("tab", { name: /Hardware/ }).click();
	await expect(machines.getByRole("tab", { name: /Hardware/ })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(page).toHaveURL(/\/machines\/win11-desktop\/hardware$/);
	expect(
		await page.evaluate(
			() => (window as unknown as { __kept?: number }).__kept,
		),
	).toBe(1);
	await expect(page.locator("section.wm-win")).toHaveCount(1);
});

test("a page address, and the old ?open= link, open the window of that page; anything else is ignored", async ({
	page,
	server,
}) => {
	await openDesktop(page, server, "/machines/dev-debian-01/hardware");
	await expect(win(page, "dev-debian-01")).toBeVisible();
	await expect(
		win(page, "dev-debian-01").getByRole("tab", { name: /Hardware/ }),
	).toHaveAttribute("aria-selected", "true");
	// The old link is the page address now.
	await expect(page).toHaveURL(/\/machines\/dev-debian-01\/hardware$/);
	await page.goto("/machines/dev-debian-01/hardware");
	await expect(win(page, "dev-debian-01")).toBeVisible();

	await page.goto("/desktop?open=https://evil.example/");
	await expect(dock(page)).toBeVisible();
	// Not a page of neo: the start app opens, next to the window from before, and no window is made of the address.
	await expect(win(page, "Overview")).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(2);
	await expect(page).toHaveURL(/\/home$/);
});

test("a page address opens the shell on that page, and / opens the start app", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	// The page the classic layout's view switch used to carry over is the address itself now.
	await page.goto("/machines/dev-debian-01/hardware");
	const machine = win(page, "dev-debian-01");
	await expect(machine).toBeVisible();
	await expect(machine.getByRole("tab", { name: /Hardware/ })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(page).toHaveURL(/\/machines\/dev-debian-01\/hardware$/);

	// / is the start app (Open at start: the Overview), next to the windows of the last layout.
	await page.goto("/");
	await expect(win(page, "Overview")).toBeVisible();
	await expect(page).toHaveURL(/\/home$/);
});

test("the New machine wizard completes in the Machines window, the new machine opens in it, and deleting it goes back to the list", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Machines");
	const machines = appWin(page, "machines");
	await machines.getByRole("link", { name: "New machine" }).first().click();
	// The wizard is a screen of the one window (it is named after the screen), not a window of its own.
	const wizard = win(page, "New machine");
	await expect(wizard).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(1);

	const next = wizard.getByRole("button", { name: "Next" });
	await next.click(); // Source: the first library image
	await next.click(); // Guest OS: Linux
	const name = wizard.getByLabel("Name", { exact: true });
	await name.fill("dev-debian-01");
	await expect(wizard.getByText(/already exists/)).toBeVisible();
	await name.fill("e2e-linux");
	await next.click();
	await next.click(); // Disk
	await next.click(); // Network
	await wizard.getByRole("button", { name: "Create machine" }).click();

	// Done: the machine takes the place of the wizard in the same window.
	await expect(
		machines.getByRole("heading", { level: 1, name: "e2e-linux" }),
	).toBeVisible({ timeout: 30_000 });
	await expect(page.locator("section.wm-win")).toHaveCount(1);
	await expect(machines).toHaveClass(/is-focus/);
	await expect(page).toHaveURL(/\/machines\/e2e-linux/);

	// It is in the list, which is one click up in the sidebar.
	await machines
		.getByRole("navigation", { name: "Machines sections" })
		.getByRole("link", { name: "Machines", exact: true })
		.click();
	await expect(machines.getByRole("row", { name: /e2e-linux/ })).toBeVisible();
	await machines
		.getByRole("row", { name: /e2e-linux/ })
		.getByText("e2e-linux")
		.first()
		.click();

	// Delete it from its page: the dialog stays inside that window, which stays and shows the list.
	await machines.getByRole("button", { name: "Shut down" }).first().click();
	await expect(machines.locator(".hero-badges")).toContainText("Stopped", {
		timeout: 20_000,
	});
	await machines
		.getByRole("button", { name: "More actions for e2e-linux" })
		.click();
	await page.getByRole("menuitem", { name: /Delete/ }).click();
	const dialog = machines.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await dialog.getByLabel(/Type .* to confirm/).fill("e2e-linux");
	await dialog.getByRole("button", { name: "Delete machine" }).click();
	await expect(machines.getByRole("table")).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(1);
	await expect(machines).toHaveClass(/is-focus/);
	await expect(machines.getByRole("row", { name: /e2e-linux/ })).toHaveCount(0);
});

test("the New stack wizard is a screen of the one Docker window; the stack opens in it, and its logs are its Logs tab", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Machines");
	const docker = await openApp(page, "Docker");
	await docker.getByRole("link", { name: "New stack" }).first().click();
	// The window's title is the screen's: the Docker window now says "New stack"; no window was added.
	const wizard = win(page, "New stack");
	await expect(wizard).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(2);
	await wizard.getByRole("button", { name: /Continue/ }).click();
	await wizard.getByLabel("Stack name").fill("hello");
	await wizard.getByRole("button", { name: /Continue/ }).click();
	await wizard.getByRole("button", { name: /Continue/ }).click();
	await wizard.getByRole("button", { name: /Continue|Skip/ }).click();
	await expect(wizard.getByText("Review and deploy")).toBeVisible();
	await wizard.getByRole("button", { name: "Deploy stack" }).click();

	const stack = win(page, "hello");
	await expect(stack).toBeVisible({ timeout: 30_000 });
	await expect(win(page, "New stack")).toHaveCount(0);
	await expect(stack.getByText("Running").first()).toBeVisible();

	// The logs are the stack's Logs tab, in the same window (there is no second window to tear them off into).
	await stack.getByRole("button", { name: "More actions for hello" }).click();
	await page.getByRole("menuitem", { name: "View logs" }).click();
	await expect(stack.getByRole("tab", { name: /Logs/ })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(win(page, "hello")).toHaveCount(1);
	await expect(page.locator("section.wm-win")).toHaveCount(2);
});

test("the disk image library opens in its own window from the Machines app menu", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await dockItem(page, "Machines").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Disk image library" }).click();
	await expect(win(page, "Disk image library")).toBeVisible();
});

test("a terminal window types into its session, and the window manager's chords do not reach the shell", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await openApp(page, "Terminal");
	const terminal = win(page, "Terminal");
	await terminal
		.getByRole("link", { name: /New session/ })
		.first()
		.click();
	await page.getByLabel("Session name").fill("work");
	await page.getByRole("button", { name: "Create session" }).click();

	// The new session is a tab of the one Terminal window (native UI B2: the window keeps its sessions as tabs).
	await expect(terminal).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(1);
	await expect(terminal.locator(".trm-status")).toContainText("Controller");
	await expect(terminal.locator(".wm-bar").getByRole("tab")).toHaveCount(1);
	await expect(
		terminal.locator(".wm-bar").getByRole("tab", { name: /work/ }),
	).toBeVisible();

	const screen = terminal.locator(".xterm-rows");
	const line = (text: string) =>
		terminal
			.locator(".xterm-rows > div")
			.filter({ hasText: new RegExp(`^${text}\\s*$`) });
	await page.keyboard.type("echo first");
	await page.keyboard.press("Enter");
	await expect(line("first")).toHaveCount(1);

	// A chord of the window manager (maximize) in the middle of a command line: it zooms the window and the shell
	// never sees it, so the line is exactly what was typed (an ESC sequence would recall the previous command).
	await page.keyboard.type("echo ab");
	await page.keyboard.press("Alt+Shift+ArrowUp");
	await expect(terminal).toHaveAttribute("data-state", "maximized");
	await page.keyboard.type("cd");
	await page.keyboard.press("Enter");
	await expect(line("abcd")).toHaveCount(1);
	expect(await screen.count()).toBe(1);
});

test("the console screen fills its window, leaves with Esc, and disconnects when minimized", async ({
	page,
	server,
}) => {
	await openDesktop(page, server, "/machines/dev-debian-01/screen");
	const consoleWin = appWin(page, "machines");
	await expect(consoleWin).toBeVisible();
	const stage = page.getByRole("region", { name: "Screen of dev-debian-01" });
	await expect(stage).toHaveAttribute("data-state", "live", {
		timeout: 15_000,
	});

	// The screen of the console: the title bar hides, the screen covers the body, Esc gives the window back.
	await expect(consoleWin).toHaveClass(/is-chromeless/);
	await expect(consoleWin.locator(".mch-console.is-fill")).toBeVisible();
	await expect(consoleWin.locator(".wm-bar")).toHaveCSS("opacity", "0");
	const body = await box(consoleWin.locator(".wm-body"));
	const filled = await box(consoleWin.locator(".mch-console.is-fill"));
	expect(Math.round(filled.width)).toBe(Math.round(body.width));
	expect(Math.round(filled.height)).toBe(Math.round(body.height));
	await page.keyboard.press("Escape");
	await expect(consoleWin).not.toHaveClass(/is-chromeless/);
	await expect(consoleWin.locator(".mch-console.is-fill")).toHaveCount(0);

	// Typing into the guest: "/" and "?" belong to it. The launcher and the shortcut list stay closed, and the key is
	// not taken from the page (it reaches noVNC, which is on the canvas).
	await stage.locator("canvas").click();
	await page.keyboard.type("ls /etc ?");
	await expect(page.getByRole("combobox", { name: /Search apps/ })).toHaveCount(
		0,
	);
	await expect(
		page.getByRole("dialog", { name: "Keyboard shortcuts" }),
	).toHaveCount(0);

	// Keyboard capture is a toggle in the screen options; Ctrl+Alt released together gives the keys back.
	await consoleWin.getByRole("button", { name: "Screen options" }).click();
	await page.getByRole("menuitem", { name: /Capture keyboard/ }).click();
	await expect(
		consoleWin.getByText("Keyboard captured, press Ctrl+Alt to release"),
	).toBeVisible();
	// While captured, the window manager's chords go to the guest too: Alt+Shift+M does not minimize the window.
	await stage.locator("canvas").click();
	await page.keyboard.press("Alt+Shift+KeyM");
	await expect(consoleWin).toBeVisible();
	await expect(
		consoleWin.getByText("Keyboard captured, press Ctrl+Alt to release"),
	).toBeVisible();
	await page.keyboard.down("Control");
	await page.keyboard.down("Alt");
	await page.keyboard.up("Alt");
	await page.keyboard.up("Control");
	await expect(
		consoleWin.getByText("Keyboard captured, press Ctrl+Alt to release"),
	).toHaveCount(0);

	// Minimized for more than 10 s: the console disconnects and keeps its last picture; restoring connects again.
	await consoleWin.getByRole("button", { name: "Minimize" }).click();
	await expect(
		page.locator('section.mch-vnc[data-state="paused"]'),
	).toHaveCount(1, { timeout: 20_000 });
	await dock(page)
		.getByRole("button", { name: /^Restore (Machines — )?dev-debian-01/ })
		.click();
	await expect(stage).toHaveAttribute("data-state", "live", {
		timeout: 15_000,
	});
});

test("a console window goes to the browser's full screen, captures the keyboard there, and gives it back", async ({
	page,
	server,
}) => {
	await openDesktop(page, server, "/machines/dev-debian-01/console");
	const consoleWin = appWin(page, "machines");
	await expect(
		page.getByRole("region", { name: "Screen of dev-debian-01" }),
	).toHaveAttribute("data-state", "live", { timeout: 15_000 });

	await consoleWin.getByRole("button", { name: "Screen options" }).click();
	await page.getByRole("menuitem", { name: /Full screen/ }).click();
	// The window frame is the full screen element; the title bar is hidden and the keyboard is captured.
	await expect
		.poll(() =>
			page.evaluate(
				() => document.fullscreenElement?.getAttribute("data-wm-id") ?? null,
			),
		)
		.not.toBeNull();
	await expect(consoleWin).toHaveClass(/is-chromeless/);
	await expect(
		consoleWin.getByText("Keyboard captured, press Ctrl+Alt to release"),
	).toBeVisible();

	// Ctrl+Alt released together gives the keys back (the browser stays in full screen).
	await page.keyboard.down("Control");
	await page.keyboard.down("Alt");
	await page.keyboard.up("Alt");
	await page.keyboard.up("Control");
	await expect(
		consoleWin.getByText("Keyboard captured, press Ctrl+Alt to release"),
	).toHaveCount(0);

	// Leaving full screen brings the title bar back.
	await page.evaluate(() => document.exitFullscreen());
	await expect
		.poll(() => page.evaluate(() => document.fullscreenElement === null))
		.toBe(true);
	await expect(consoleWin).not.toHaveClass(/is-chromeless/);
});

test("the Machines window offers its console on a full-window screen of the same window", async ({
	page,
	server,
}) => {
	await openDesktop(page, server, "/machines/dev-debian-01/console");
	const machines = appWin(page, "machines");
	await machines.getByRole("button", { name: "Fill window" }).click();
	await expect(machines).toHaveClass(/is-chromeless/);
	await expect(machines.locator(".mch-console.is-fill")).toBeVisible();
	await expect(page.locator("section.wm-win")).toHaveCount(1);
});

// ---- Desktop preferences and wallpaper (M8) ----

const root = (page: Page) => page.locator(".wm-desktop");
/** Resolves when the next `desktop.prefs.set` call has been answered (the page sends a burst of changes as one, after 300 ms). */
const prefsSaved = (page: Page) =>
	page.waitForResponse(
		(response) => response.url().includes("desktop.prefs.set") && response.ok(),
	);

/** The marker codes of a JPEG in file order (a scan counts once: its entropy-coded data is skipped). */
function jpegMarkers(jpeg: Buffer): number[] {
	const markers: number[] = [];
	let at = 2;
	while (at + 2 <= jpeg.length) {
		const marker = jpeg[at + 1] as number;
		markers.push(marker);
		if (marker === 0xd9) break;
		at += 2 + jpeg.readUInt16BE(at + 2);
		if (marker === 0xda)
			while (
				at + 1 < jpeg.length &&
				!(
					jpeg[at] === 0xff &&
					jpeg[at + 1] !== 0 &&
					((jpeg[at + 1] as number) < 0xd0 || (jpeg[at + 1] as number) > 0xd7)
				)
			)
				at += 1;
	}
	return markers;
}

/** Opens the neo menu's "Desktop settings": the Settings window on its Desktop section. */
async function openDesktopSettings(page: Page) {
	await page.getByRole("button", { name: "neod menu" }).click();
	await page.getByRole("menuitem", { name: "Desktop settings" }).click();
	const settings = win(page, "Settings");
	await expect(
		settings.getByRole("heading", { name: "Appearance & Dock", level: 1 }),
	).toBeVisible();
	return settings;
}

test("Desktop settings opens on its section; accent, wallpaper, Dock and animations apply at once and survive a reload", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openDesktopSettings(page);

	const saved = prefsSaved(page);
	await settings.getByTitle("Violet").click();
	await expect(root(page)).toHaveAttribute("data-accent", "violet");
	// the accent tokens change on the desktop root, not on the page
	await expect(root(page)).toHaveCSS("--accent", "#a78bfa");
	await expect(page.locator("html")).not.toHaveCSS("--accent", "#a78bfa");

	await settings.getByTitle("Dusk").click();
	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "dusk");

	await settings.getByRole("button", { name: "Left", exact: true }).click();
	await expect(root(page)).toHaveAttribute("data-dock", "left");
	await expect(dock(page)).toHaveAttribute("aria-orientation", "vertical");

	await settings.getByRole("button", { name: "Off", exact: true }).click();
	await expect(root(page)).toHaveClass(/no-anim/);
	await saved;

	await page.reload();
	await expect(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
	await expect(root(page)).toHaveAttribute("data-accent", "violet");
	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "dusk");
	await expect(root(page)).toHaveAttribute("data-dock", "left");
	await expect(root(page)).toHaveClass(/no-anim/);
});

test("the Dock size and auto-hide settings change the Dock", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const before = await box(dockItem(page, "Machines"));
	const settings = await openDesktopSettings(page);

	await settings.getByLabel("Dock icon size").fill("80");
	await expect
		.poll(async () => (await box(dockItem(page, "Machines"))).width)
		.toBeGreaterThan(before.width + 10);

	await settings
		.getByRole("switch", { name: "Hide the Dock automatically" })
		.press("Space");
	await expect(dock(page)).toHaveAttribute("data-autohide", "true");
	// away from the pointer the Dock has slid off the bottom edge ...
	await page.mouse.move(720, 300);
	const viewport = page.viewportSize();
	await expect
		.poll(async () => (await box(dock(page))).y)
		.toBeGreaterThan((viewport?.height ?? 900) - 20);
	// ... and a window can use the room: maximizing reaches the bottom of the screen
	const settingsBox = await box(settings);
	await settings.getByRole("button", { name: "Maximize" }).click();
	await expect
		.poll(async () => {
			const b = await box(settings);
			return Math.round(b.y + b.height);
		})
		.toBeGreaterThan(Math.round(settingsBox.y + settingsBox.height));
	const layer = await box(page.getByTestId("window-layer"));
	const maxed = await box(settings);
	expect(Math.round(maxed.y + maxed.height)).toBe(
		Math.round(layer.y + layer.height),
	);
	// Hovering its edge brings it back.
	await page.mouse.move(720, (viewport?.height ?? 900) - 3);
	await expect
		.poll(async () => (await box(dock(page))).y)
		.toBeLessThan((viewport?.height ?? 900) - 40);
});

test("turning snapping off lets a window rest at the edge", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openDesktopSettings(page);
	await settings.getByRole("switch", { name: "Snap windows" }).press("Space");
	await expect(
		settings.getByRole("switch", { name: "Snap windows" }),
	).not.toBeChecked();

	const area = await workArea(page);
	await dragTitle(
		page,
		"Settings",
		{ x: area.x + 2, y: area.y + 300 },
		{ release: false },
	);
	await expect(page.getByTestId("snap-preview")).toHaveCount(0);
	await page.mouse.up();
	await expect(settings).toHaveAttribute("data-state", "normal");
});

test("an own wallpaper is re-encoded, stored on the host, served as an image to the owner only, and removable", async ({
	page,
	server,
	browser,
	browserName,
}) => {
	test.skip(
		browserName === "webkit",
		"WebKit has no WebP canvas encoder: it takes the JPEG path (next tests)",
	);
	await openDesktop(page, server);
	const settings = await openDesktopSettings(page);

	// A 1 x 1 PNG; the page turns it into a WebP before it leaves the browser.
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	const upload = page.waitForResponse(
		(response) =>
			response.url().endsWith("/desktop/wallpaper") &&
			response.request().method() === "POST",
	);
	const saved = prefsSaved(page);
	await settings
		.getByTestId("wallpaper-file")
		.setInputFiles({ name: "holiday.png", mimeType: "image/png", buffer: png });
	const response = await upload;
	expect(response.status()).toBe(200);
	const request = response.request();
	expect(request.headers()["content-type"]).toBe("image/webp");
	const { hash } = (await response.json()) as { hash: string };
	await saved;

	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "custom");
	await expect(page.locator(".wm-wall")).toHaveCSS(
		"background-image",
		new RegExp(`/desktop/wallpaper/${hash}`),
	);

	// The owner's session gets the picture with the hardening headers ...
	const served = await page.request.get(`/desktop/wallpaper/${hash}`);
	expect(served.status()).toBe(200);
	expect(served.headers()["content-type"]).toBe("image/webp");
	expect(served.headers()["x-content-type-options"]).toBe("nosniff");
	expect(served.headers()["content-security-policy"]).toContain("sandbox");
	// What the host kept is a WebP file, not the PNG that was chosen (the server stores nothing else).
	const stored = await served.body();
	expect(stored.subarray(0, 4).toString("latin1")).toBe("RIFF");
	expect(stored.subarray(8, 12).toString("latin1")).toBe("WEBP");
	// ... a visitor without a session gets nothing.
	const stranger = await browser.newContext();
	const denied = await stranger.request.get(
		`${server.baseURL}/desktop/wallpaper/${hash}`,
	);
	expect(denied.status()).toBe(401);
	await stranger.close();

	await page.reload();
	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "custom");

	// Removing the picture goes back to the neo wallpaper and deletes the file on the host.
	const removed = prefsSaved(page);
	const settingsAgain = await openDesktopSettings(page);
	await settingsAgain.getByRole("button", { name: "Remove picture" }).click();
	await removed;
	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "neo");
	expect((await page.request.get(`/desktop/wallpaper/${hash}`)).status()).toBe(
		404,
	);
});

test("an own wallpaper from a browser without a WebP encoder falls back to JPEG: stored and served as a JPEG, and removable", async ({
	page,
	server,
}) => {
	// Safari answers a PNG when canvas.toBlob is asked for WebP: force the same here.
	await page.addInitScript(() => {
		const toBlob = HTMLCanvasElement.prototype.toBlob;
		HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
			return toBlob.call(
				this,
				callback,
				type === "image/webp" ? "image/png" : type,
				quality,
			);
		};
	});
	await openDesktop(page, server);
	const settings = await openDesktopSettings(page);

	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	const upload = page.waitForResponse(
		(response) =>
			response.url().endsWith("/desktop/wallpaper") &&
			response.request().method() === "POST",
	);
	const saved = prefsSaved(page);
	await settings
		.getByTestId("wallpaper-file")
		.setInputFiles({ name: "holiday.png", mimeType: "image/png", buffer: png });
	const response = await upload;
	expect(response.status(), await response.text()).toBe(200);
	expect(response.request().headers()["content-type"]).toBe("image/jpeg");
	const { hash } = (await response.json()) as { hash: string };
	await saved;

	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "custom");
	const served = await page.request.get(`/desktop/wallpaper/${hash}`);
	expect(served.status()).toBe(200);
	expect(served.headers()["content-type"]).toBe("image/jpeg");
	expect(served.headers()["x-content-type-options"]).toBe("nosniff");
	// What the host kept is a bare JPEG from the browser's canvas: start marker first, end marker last, and no metadata
	// whatever the browser's encoder wrote (Chrome: an ICC profile; Safari: Exif and Photoshop segments): one JFIF stamp only.
	const stored = await served.body();
	expect([stored[0], stored[1]]).toEqual([0xff, 0xd8]);
	expect([stored.at(-2), stored.at(-1)]).toEqual([0xff, 0xd9]);
	const markers = jpegMarkers(stored);
	expect(markers.filter((m) => (m >= 0xe0 && m <= 0xef) || m === 0xfe)).toEqual(
		[0xe0],
	);
	expect(stored.includes("Exif")).toBe(false);
	expect(stored.includes("ICC_PROFILE")).toBe(false);

	const removed = prefsSaved(page);
	const settingsAgain = await openDesktopSettings(page);
	await settingsAgain.getByRole("button", { name: "Remove picture" }).click();
	await removed;
	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "neo");
	expect((await page.request.get(`/desktop/wallpaper/${hash}`)).status()).toBe(
		404,
	);
});

test("an own wallpaper in Safari's engine, with nothing forced: canvas.toBlob has no WebP, the upload falls back to its own JPEG (Exif, Photoshop) and the host keeps it clean", async ({
	page,
	server,
	browserName,
}) => {
	test.skip(
		browserName !== "webkit",
		"WebKit only: NEO_E2E_WEBKIT=1 pnpm e2e … --project=webkit",
	);
	await openDesktop(page, server);
	// (a) what WebKit's encoder does with the request the page makes
	const webpAnswer = await page.evaluate(
		() =>
			new Promise<string>((resolve) => {
				const canvas = document.createElement("canvas");
				canvas.width = canvas.height = 4;
				canvas.toBlob(
					(blob) => resolve(blob?.type ?? "null"),
					"image/webp",
					0.85,
				);
			}),
	);
	expect(webpAnswer).not.toBe("image/webp");
	const jpegProbe = await page.evaluate(
		() =>
			new Promise<number[]>((resolve) => {
				const canvas = document.createElement("canvas");
				canvas.width = canvas.height = 4;
				canvas.toBlob(
					async (blob) =>
						resolve([...new Uint8Array((await blob?.arrayBuffer()) ?? [])]),
					"image/jpeg",
					0.85,
				);
			}),
	);
	// WebKit's own canvas JPEG carries Exif: the server has to deal with it.
	expect(jpegMarkers(Buffer.from(jpegProbe))).toContain(0xe1);

	const settings = await openDesktopSettings(page);
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	const upload = page.waitForResponse(
		(response) =>
			response.url().endsWith("/desktop/wallpaper") &&
			response.request().method() === "POST",
	);
	const saved = prefsSaved(page);
	await settings
		.getByTestId("wallpaper-file")
		.setInputFiles({ name: "holiday.png", mimeType: "image/png", buffer: png });
	const response = await upload;
	expect(response.status(), await response.text()).toBe(200);
	expect(response.request().headers()["content-type"]).toBe("image/jpeg");
	// (b) the upload is that canvas JPEG (it carries Exif, see above); what the host kept has none
	const { hash } = (await response.json()) as { hash: string };
	await saved;
	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "custom");
	const served = await page.request.get(`/desktop/wallpaper/${hash}`);
	expect(served.status()).toBe(200);
	expect(served.headers()["content-type"]).toBe("image/jpeg");
	const stored = await served.body();
	expect(
		jpegMarkers(stored).filter((m) => (m >= 0xe0 && m <= 0xef) || m === 0xfe),
	).toEqual([0xe0]);
	expect(stored.includes("Exif")).toBe(false);
	expect(stored.includes("Photoshop")).toBe(false);
	// the page can show it
	await page.reload();
	await expect(page.locator(".wm-wall")).toHaveAttribute("data-wall", "custom");
	const shown = await page.evaluate(
		(url) =>
			new Promise<boolean>((resolve) => {
				const img = new Image();
				img.onload = () => resolve(img.naturalWidth > 0);
				img.onerror = () => resolve(false);
				img.src = url;
			}),
		`/desktop/wallpaper/${hash}`,
	);
	expect(shown).toBe(true);
});

test("the server refuses a wallpaper that is not a plain WebP", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	// The CSRF token is in the page's memory only; the browser's own request helper has the cookie but not the token.
	const noToken = await page.request.post("/desktop/wallpaper", {
		headers: { "content-type": "image/webp" },
		data: Buffer.from("RIFF"),
	});
	expect(noToken.status()).toBe(403);
	const svg = await page.evaluate(async () => {
		const { csrfToken } = await (
			await fetch("/trpc/auth.me", { credentials: "same-origin" })
		)
			.json()
			.then((j) => j.result.data);
		const res = await fetch("/desktop/wallpaper", {
			method: "POST",
			headers: { "content-type": "image/webp", "x-neo-csrf": csrfToken },
			body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
		});
		return res.status;
	});
	expect(svg).toBe(400);
});

test("Open at start decides what / opens: the Overview, or the layout of the last session", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const settings = await openDesktopSettings(page);
	const start = settings.getByRole("region", { name: "Start" });
	await expect(start.getByRole("button", { name: "Overview" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	const saved = prefsSaved(page);
	await start.getByRole("button", { name: "Last app" }).click();
	await saved;

	// Last app: the windows of the last session are what comes back, the Overview is not opened next to them.
	await page.goto("/");
	await expect(win(page, "Settings")).toBeVisible();
	await expect(win(page, "Overview")).toHaveCount(0);
	await expect(page).toHaveURL(/\/settings\/appearance$/);

	const back = prefsSaved(page);
	await win(page, "Settings")
		.getByRole("region", { name: "Start" })
		.getByRole("button", { name: "Overview" })
		.click();
	await back;
	await page.goto("/");
	await expect(win(page, "Overview")).toBeVisible();
});

test("Reset layout closes the windows and brings the Dock back to its default; Reset desktop restores the defaults", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	// Unpin Docker and close it: it leaves the Dock.
	await openApp(page, "Machines");
	const docker = await openApp(page, "Docker");
	await dockItem(page, "Docker").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Remove from Dock" }).click();
	await docker.getByRole("button", { name: "Close", exact: true }).click();
	await expect(dockItem(page, "Docker")).toHaveCount(0);
	const settings = await openDesktopSettings(page);

	await settings.getByTitle("Pink").click();
	await expect(root(page)).toHaveAttribute("data-accent", "pink");

	await settings.getByRole("button", { name: "Reset layout" }).click();
	// every window closed, then Settings came back where the owner was; the pins are the owner's arrangement and stay unpinned
	await expect(win(page, "Machines")).toHaveCount(0);
	await expect(win(page, "Settings")).toHaveCount(1);
	await expect(dockItem(page, "Docker")).toHaveCount(0);
	// the preferences were not touched
	await expect(root(page)).toHaveAttribute("data-accent", "pink");

	const again = win(page, "Settings");
	const saved = page.waitForResponse((r) =>
		r.url().includes("desktop.prefs.reset"),
	);
	await again.getByRole("button", { name: "Reset desktop" }).click();
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Reset desktop" })
		.click();
	await saved;
	await expect(root(page)).toHaveAttribute("data-accent", "neo");
});

test("the App Drawer searches, adds a link app, pins it to the Dock and the desktop, files it in a folder and deletes it", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	const drawer = page.getByRole("dialog", { name: "App Drawer" });
	const openDrawer = async () => {
		await dockItem(page, "App Drawer").click();
		await expect(drawer).toBeVisible();
	};
	const menuOf = async (title: string, item: string | RegExp) => {
		await drawer.getByRole("button", { name: `Options for ${title}` }).click();
		await page.getByRole("menuitem", { name: item }).click();
	};

	await openDrawer();
	// the search is flat and filters by title
	await drawer.getByRole("searchbox", { name: "Search apps" }).fill("mach");
	await expect(
		drawer.getByRole("button", { name: /^Machines,/ }),
	).toBeVisible();
	await expect(drawer.getByRole("button", { name: /^Settings,/ })).toHaveCount(
		0,
	);
	await drawer.getByRole("searchbox", { name: "Search apps" }).fill("");

	// a link app: an address outside neo is never framed, it opens in a browser tab
	await drawer.getByRole("button", { name: "Add app" }).click();
	const form = page.getByRole("dialog", { name: "Add app" });
	await form.getByLabel("Name", { exact: true }).fill("Docs");
	await form
		.getByLabel("Address", { exact: true })
		.fill("https://example.org/");
	await expect(form.getByText(/Opens in a new browser tab/)).toBeVisible();
	await form.getByRole("button", { name: "Add app" }).click();
	await expect(form).toHaveCount(0);
	// the Drawer closes while the dialog is open; the new app is in it when it comes back
	await openDrawer();
	await expect(drawer.getByRole("button", { name: /^Docs,/ })).toBeVisible();

	// pin to the Dock; the Drawer is modal, so the Dock is checked after it closes
	await menuOf("Docs", "Pin to Dock");
	await menuOf("Docs", "Add to desktop");
	await page.keyboard.press("Escape");
	await expect(drawer).toHaveCount(0);
	await expect(dockItem(page, "Docs")).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Docs, on the desktop" }),
	).toBeVisible();

	// the Dock entry opens the address in a tab of the browser, with no opener
	await page.context().route("https://example.org/**", (route) =>
		route.fulfill({
			status: 200,
			contentType: "text/html",
			body: "<title>x</title>",
		}),
	);
	const popup = page.waitForEvent("popup");
	await dockItem(page, "Docs").click();
	expect((await popup).url()).toBe("https://example.org/");

	// pins and icons are server-side preferences: they survive a reload
	// (the page sends a burst of changes as one, 300 ms later: wait until the server has them)
	await expect
		.poll(async () =>
			page.evaluate(async () => {
				const response = await fetch(
					`/trpc/desktop.prefs.get?batch=1&input=${encodeURIComponent(JSON.stringify({ 0: {} }))}`,
				);
				const body = (await response.json()) as {
					result: {
						data: { placement: { dock: string[]; desktop: unknown[] } };
					};
				}[];
				const placement = body[0]?.result.data.placement;
				return [
					placement?.dock.some((ref) => ref.startsWith("app:")),
					placement?.desktop.length,
				];
			}),
		)
		.toEqual([true, 1]);
	await page.reload();
	await expect(dockItem(page, "Docs")).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Docs, on the desktop" }),
	).toBeVisible();

	// a folder
	await openDrawer();
	await menuOf("Docs", "Move to a new folder");
	await expect(
		drawer.getByRole("button", { name: "New folder, folder" }),
	).toBeVisible();

	// delete takes it out of the Drawer, the Dock and the desktop
	await menuOf("Docs", "Delete…");
	await page
		.getByRole("dialog", { name: "Delete Docs?" })
		.getByRole("button", { name: "Delete shortcut" })
		.click();
	await expect(drawer.getByRole("button", { name: /^Docs,/ })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(dockItem(page, "Docs")).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "Docs, on the desktop" }),
	).toHaveCount(0);
});

// Native UI U1b: a narrow viewport gets the phone shell (its dock) instead of the desktop, whatever the address.
test("a narrow viewport shows the phone shell instead of the desktop, at / and at a page address", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	if (!isMobile) await page.setViewportSize({ width: 600, height: 800 });
	for (const address of ["/desktop", "/", "/machines"]) {
		await page.goto(address);
		await expect(page.getByRole("navigation", { name: "Dock" })).toBeVisible();
		await expect(page.getByRole("toolbar", { name: "Menu bar" })).toHaveCount(
			0,
		);
	}
	await expect(page).toHaveURL(/\/machines$/);
});

/** A row of the Files window's list (the same rows as the classic files panel). */
const fileRow = (w: Locator, name: string) =>
	w.getByRole("row", { name, exact: true });
/** Every Files window: their titles change with the folder they show, so they are told apart by position. */
const fileWindows = (page: Page) =>
	page
		.getByRole("region", { name: "Files", exact: true })
		.and(page.locator("section.wm-win"));

test("Files opens from the launcher and lists the host's files; every launch is a window of its own: the Dock menu offers New window and a folder opened stays in its window", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await page.keyboard.press("ControlOrMeta+k");
	await page.getByRole("combobox", { name: /Search apps/ }).fill("files");
	await page.keyboard.press("Enter");
	await expect(win(page, "Files")).toBeVisible();
	await expect(fileRow(win(page, "Files"), "README.md")).toBeVisible();
	await expect(fileRow(win(page, "Files"), ".profile")).toBeHidden();

	// Files has several windows: the Dock's menu offers another one, and a folder opened in it stays in that window.
	const everyFilesWindow = page.locator('section.wm-win[data-app="files"]');
	await expect(everyFilesWindow).toHaveCount(1);
	await dockItem(page, "Files").click({ button: "right" });
	await page.getByRole("menuitem", { name: "New window" }).click();
	await expect(everyFilesWindow).toHaveCount(2);
	await fileRow(fileWindows(page).last(), "notes").dblclick();
	await expect(win(page, "Files: notes")).toBeVisible();
	await expect(everyFilesWindow).toHaveCount(2);
	await expect(fileRow(win(page, "Files: notes"), "todo.txt")).toBeVisible();
	// the other one still shows the host's root
	await expect(fileRow(win(page, "Files"), "README.md")).toBeVisible();
});
test("closing a Files window with unsaved text asks first; Keep open keeps the text, Close anyway closes it", async ({
	page,
	server,
}) => {
	await openDesktop(page, server);
	await page.keyboard.press("ControlOrMeta+k");
	await page.getByRole("combobox", { name: /Search apps/ }).fill("files");
	await page.keyboard.press("Enter");
	// The only window on the desktop: its title changes with the folder, so it is found as the section.
	const files = page.locator("section.wm-win");
	await fileRow(files, "notes").dblclick();
	await fileRow(files, "todo.txt").dblclick();
	const editor = files.getByLabel("Contents of todo.txt");
	await expect(editor).toHaveValue("buy milk\nwrite docs\n");
	await editor.click();
	await page.keyboard.press("ControlOrMeta+End");
	await page.keyboard.type("ship it");

	await files.getByRole("button", { name: "Close", exact: true }).click();
	const ask = files.getByRole("dialog", { name: "Close this window?" });
	await expect(ask).toContainText("unsaved changes");
	await ask.getByRole("button", { name: "Keep open" }).click();
	await expect(ask).toHaveCount(0);
	await expect(editor).toHaveValue("buy milk\nwrite docs\nship it");

	await files.getByRole("button", { name: "Close", exact: true }).click();
	await files.getByRole("button", { name: "Close anyway" }).click();
	await expect(page.locator("section.wm-win")).toHaveCount(0);
});

test("signed out, /desktop goes to the login page", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.context().clearCookies();
	await page.goto("/desktop");
	await expect(page).toHaveURL(/\/login$/);
});

// Native UI U1b: the native shell does not depend on the `desktop` feature (that one only keeps the server's prefs).
test.describe("desktop feature not built", () => {
	test.use({ serverEnv: { NEO_FEATURES: "home,settings" } });

	test("the shell opens on its own: /desktop is the start app, and the drawer does not offer Add app", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetup(page, server);
		await page.goto("/desktop");
		await expect(page).toHaveURL(/\/home$/);
		if (isMobile)
			await expect(
				page.getByRole("navigation", { name: "Dock" }),
			).toBeVisible();
		else {
			await expect(
				page.getByRole("toolbar", { name: "Menu bar" }),
			).toBeVisible();
			// "Add app" calls the server's desktop API, which this host does not have: the drawer does not offer it.
			await page.getByRole("button", { name: "App Drawer" }).click();
			await expect(
				page.getByRole("searchbox", { name: "Search apps" }),
			).toBeVisible();
			await expect(
				page.getByRole("button", { name: "New folder" }),
			).toBeVisible();
			await expect(page.getByRole("button", { name: /Add app/ })).toHaveCount(
				0,
			);
		}
	});

	// The server refuses the desktop API without the feature (and logs an error per call): the shell must not ask it.
	test("the shell never calls the server's desktop API", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetup(page, server);
		const calls: string[] = [];
		page.on("request", (request) => {
			const url = request.url();
			if (/\/trpc\/[^?]*desktop\./.test(url)) calls.push(url);
		});
		for (const address of ["/home", "/", "/desktop", "/settings"]) {
			await page.goto(address);
			await expect(
				isMobile
					? page.getByRole("navigation", { name: "Dock" })
					: page.getByRole("toolbar", { name: "Menu bar" }),
			).toBeVisible();
		}
		// a debounced or lazy call would land here
		await page.waitForTimeout(800);
		expect(calls).toEqual([]);
	});

	// Settings > Desktop edits what the server keeps: without the feature the neo menu does not lead there, and a typed
	// address says the desktop is switched off instead of asking the server.
	test("Desktop settings is not offered, and its address asks the server for nothing", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetup(page, server);
		const calls: string[] = [];
		page.on("request", (request) => {
			const url = request.url();
			if (/\/trpc\/[^?]*desktop\./.test(url)) calls.push(url);
		});
		if (!isMobile) {
			await page.goto("/desktop");
			await page.getByRole("button", { name: "neod menu" }).click();
			await expect(
				page.getByRole("menuitem", { name: "About neod" }),
			).toBeVisible();
			await expect(
				page.getByRole("menuitem", { name: "Desktop settings" }),
			).toHaveCount(0);
			await page.keyboard.press("Escape");
		}
		await page.goto("/settings/appearance");
		await expect(page.getByText("Desktop is switched off")).toBeVisible();
		await expect(
			page.getByText("Could not load the desktop settings"),
		).toHaveCount(0);
		await page.waitForTimeout(800);
		expect(calls).toEqual([]);
	});
});
