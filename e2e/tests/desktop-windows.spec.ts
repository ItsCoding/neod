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

/** Puts 24 minimised windows and eight desktops into the stored layout and loads it. */
async function crowd(page: Page) {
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
	// So many are over the window limit: the message about it (until closed, it lies over the Dock's end) is not asked here.
	await page.addStyleTag({ content: ".toasts { display: none }" });
}

/** The app icons, the drawer, search and the switcher take a click where they are; no icon is under 28 px. */
async function dockInReach(page: Page) {
	const found = await dock(page).evaluate((bar) => {
		const size = (el: Element) => {
			const r = el.getBoundingClientRect();
			return Math.min(r.width, r.height);
		};
		const fixed = [
			...bar.querySelectorAll("[data-dock-item]:not(.min)"),
		] as HTMLElement[];
		return {
			smallest: Math.min(...[...bar.querySelectorAll(".dk")].map(size)),
			missed: fixed
				.filter((el) => {
					const r = el.getBoundingClientRect();
					const hit = document.elementFromPoint(
						r.x + r.width / 2,
						r.y + r.height / 2,
					);
					return !el.contains(hit);
				})
				.map((el) => el.getAttribute("aria-label")),
		};
	});
	expect(found.smallest).toBeGreaterThanOrEqual(28);
	expect(found.missed).toEqual([]);
}

/** The tooltip of an icon in a part that scrolls is whole and next to its icon. */
async function tipByIcon(icon: Locator, side: string) {
	await icon.hover();
	await expect
		.poll(async () => {
			const at = await box(icon);
			const tip = await box(icon.locator(".dk-tip"));
			const middle = (b: typeof at) => [b.x + b.width / 2, b.y + b.height / 2];
			const [x, y] = middle(at) as [number, number];
			const [tx, ty] = middle(tip) as [number, number];
			if (side === "bottom")
				return Math.abs(tx - x) < 4 && tip.y + tip.height < at.y;
			if (Math.abs(ty - y) >= 4) return false;
			return side === "left"
				? tip.x > at.x + at.width
				: tip.x + tip.width < at.x;
		})
		.toBe(true);
}

for (const side of ["bottom", "left", "right"]) {
	test(`with 24 minimised windows and eight desktops everything in a ${side} Dock is in reach`, async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await page.goto("/settings/appearance");
		if (side !== "bottom") {
			await appWin(page, "settings")
				.getByRole("group", { name: "Dock position" })
				.getByRole("button", { name: side === "left" ? "Left" : "Right" })
				.click();
			await expect(page.locator(`.wm-dock-${side}`)).toBeVisible();
		}
		await page.setViewportSize({ width: 1280, height: 720 });
		await expect(dock(page)).toBeVisible();
		await expect(appWin(page, "settings")).toBeVisible();
		await crowd(page);
		await switcherOnScreen(page);
		await dockInReach(page);
		await tipByIcon(dock(page).locator(".dk-apps .dk").first(), side);
		await tipByIcon(dock(page).locator(".dk.min").first(), side);
		// A wheel reaches the minimised windows that do not fit; the last one can then be clicked.
		await page.mouse.wheel(0, 4000);
		const mins = dock(page).locator(".dk-mins");
		await expect
			.poll(() => mins.evaluate((el) => el.scrollLeft + el.scrollTop))
			.toBeGreaterThan(0);
		const last = dock(page).locator(".dk.min").last();
		await tipByIcon(last, side);
		await last.click();
		await expect(dock(page).locator(".dk.min")).toHaveCount(23);
		// On a screen too small for the apps alone, their part scrolls as well.
		await page.setViewportSize({ width: 1024, height: 420 });
		for (const icon of await dock(page)
			.locator("[data-dock-item].dk:not(.min)")
			.all())
			await icon.click({ trial: true });
	});
}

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

test("the keyboard stays with the window that looks focused: title bar, shown desktop, a layout for another window", async ({
	page,
	server,
}) => {
	const { settings } = await openTwo(page, server);
	await settings.getByRole("button", { name: "Window menu" }).click();
	await page.getByRole("menuitem", { name: "Left half" }).click();
	await dockIcon(page, "Terminal").click();
	const terminal = appWin(page, "terminal");
	await terminal
		.getByRole("link", { name: /New session/ })
		.first()
		.click();
	await page.getByLabel("Session name").fill("work");
	await page.getByRole("button", { name: "Create session" }).click();
	await expect(terminal.locator(".trm-status")).toContainText("Controller");
	const home = () =>
		page.evaluate(
			() =>
				document.activeElement?.closest("section.wm-win.is-focus") !== null &&
				document.activeElement?.matches(".xterm-helper-textarea") === true,
		);
	await expect.poll(home).toBe(true);
	const bar = await box(terminal.getByRole("toolbar").first());
	await page.mouse.click(bar.x + bar.width * 0.62, bar.y + 10);
	await expect.poll(home).toBe(true);
	await dock(page).getByRole("button", { name: "All desktops" }).click();
	const overview = page.getByRole("dialog", { name: "All desktops" });
	await overview.getByRole("button", { name: "New desktop" }).click();
	await overview.getByRole("button", { name: "Done" }).click();
	await expect.poll(home).toBe(true);
	await desk(page, 1).click();
	await expect.poll(home).toBe(true);
	await terminal.getByRole("button", { name: "Window menu" }).click();
	await page.getByRole("menuitem", { name: "Right half" }).click();
	await expect.poll(home).toBe(true);
	// A layout for another window: the keyboard goes with it, not to the terminal under it.
	await settings.getByRole("button", { name: "Maximize" }).hover();
	await page
		.getByRole("dialog", { name: /^Layouts for Settings/ })
		.getByRole("button", { name: "Right half" })
		.first()
		.click();
	await expect
		.poll(() => settings.evaluate((el) => el.contains(document.activeElement)))
		.toBe(true);
});

/** A terminal session as the window in front, with Settings on the left half behind it. */
async function terminalInFront(
	page: Page,
	server: Parameters<typeof firstRunSetup>[1],
) {
	const { settings } = await openTwo(page, server);
	await settings.getByRole("button", { name: "Window menu" }).click();
	await page.getByRole("menuitem", { name: "Left half" }).click();
	await dockIcon(page, "Terminal").click();
	const terminal = appWin(page, "terminal");
	await terminal
		.getByRole("link", { name: /New session/ })
		.first()
		.click();
	await page.getByLabel("Session name").fill("work");
	await page.getByRole("button", { name: "Create session" }).click();
	await expect(terminal.locator(".trm-status")).toContainText("Controller");
	await terminal.getByRole("button", { name: "Window menu" }).click();
	await page.getByRole("menuitem", { name: "Right half" }).click();
	await expect(terminal).toHaveClass(/is-focus/);
	return { settings, terminal };
}

const selected = (page: Page) =>
	page.evaluate(() => String(getSelection()).trim());

/** The box of the text itself, not of the element around it. */
const textBox = (locator: Locator) =>
	locator.evaluate((el) => {
		const range = document.createRange();
		range.selectNodeContents(el);
		const { x, y, width, height } = range.getClientRects()[0] as DOMRect;
		return { x, y, width, height };
	});

async function dragOver(page: Page, text: Locator) {
	const at = await textBox(text);
	const y = at.y + at.height / 2;
	await page.mouse.move(at.x + 1, y);
	await page.mouse.down();
	await page.mouse.move(at.x + at.width / 2, y, { steps: 5 });
	await page.mouse.move(at.x + at.width - 1, y, { steps: 5 });
	await page.mouse.up();
}

test("the text of a message can be selected and copied while a terminal looks focused, and typing goes on in the terminal", async ({
	page,
	server,
}) => {
	const { settings, terminal } = await terminalInFront(page, server);
	// A failure stays until it is closed.
	await page.route(/\/trpc\/auth\.logout/, (route) => route.abort());
	await page.getByRole("button", { name: "Account menu" }).click();
	await page.getByRole("menuitem", { name: /Log out/ }).click();
	await page
		.getByRole("dialog", { name: "Log out of neod?" })
		.getByRole("button", { name: "Log out", exact: true })
		.click();
	const message = page
		.getByRole("alert")
		.filter({ hasText: "Could not log out" });
	const reason = message.locator("small");
	await expect(reason).toContainText("The session is still open");
	// The message slides in: before it stands still, a point measured on its text is not on the text any more.
	await message.evaluate((el) =>
		Promise.all(el.getAnimations().map((running) => running.finished)),
	);
	const at = await textBox(reason);
	const middle = [at.x + at.width / 2, at.y + at.height / 2] as const;

	const copied = () =>
		page.evaluate(
			() =>
				new Promise<string>((done) =>
					document.addEventListener("copy", () => done(`${getSelection()}`), {
						once: true,
					}),
				),
		);
	const ways: [string, () => Promise<unknown>, RegExp][] = [
		["drag", () => dragOver(page, reason), /session is still ope/],
		["double click", () => page.mouse.dblclick(...middle), /^\S+$/],
		[
			"triple click",
			() => page.mouse.click(...middle, { clickCount: 3 }),
			/The session is still open/,
		],
	];
	for (const [way, select, text] of ways) {
		await select();
		// Longer than anything that could still take it away.
		await page.waitForTimeout(150);
		expect(await selected(page), way).toMatch(text);
		const copy = copied();
		await page.keyboard.press("ControlOrMeta+c");
		expect(await copy, way).toMatch(text);
		await expect(terminal.locator(".xterm-helper-textarea"), way).toBeFocused();
		const word = `after-${way.replace(" ", "-")}`;
		await page.keyboard.type(`echo ${word}`);
		await page.keyboard.press("Enter");
		await expect(
			terminal
				.locator(".xterm-rows > div")
				.filter({ hasText: new RegExp(`^${word}\\s*$`) }),
		).toHaveCount(1);
	}

	// The text of a window behind: that window comes forward, and the keyboard with it.
	const heading = settings.locator(".wm-body h1, .wm-body h2").first();
	await dragOver(page, heading);
	await page.waitForTimeout(150);
	expect(await selected(page)).not.toBe("");
	await expect(settings).toHaveClass(/is-focus/);
	expect(
		await settings.evaluate((el) => el.contains(document.activeElement)),
	).toBe(true);
});

/** A real sandboxed frame with a text field, as an embedded app, at the top of the content of `win`. */
async function embed(page: Page, win: Locator) {
	await win.locator(".wm-body").evaluate((body) => {
		const frame = document.createElement("iframe");
		frame.setAttribute("sandbox", "allow-scripts");
		frame.title = "Embedded app";
		frame.style.cssText =
			"position:absolute;inset:0;z-index:9;width:100%;height:160px;background:#fff";
		frame.srcdoc = `<input aria-label="File" style="width:200px;height:40px">`;
		body.append(frame);
	});
	return page
		.frameLocator("iframe[title='Embedded app']")
		.getByRole("textbox", { name: "File" });
}

test("a press on the front window's title bar, edge or border takes the keyboard out of an embedded app", async ({
	page,
	server,
}) => {
	const { settings, terminal } = await terminalInFront(page, server);
	const field = await embed(page, settings);
	const bar = await box(terminal.getByRole("toolbar").first());
	const onBar = [bar.x + bar.width * 0.62, bar.y + 10] as const;
	const clickMiddle = async (target: Locator) => {
		const at = await box(target);
		await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
	};
	const ways: [string, () => Promise<unknown>][] = [
		["bar", () => page.mouse.click(...onBar)],
		[
			"drag",
			async () => {
				await page.mouse.move(...onBar);
				await page.mouse.down();
				await page.mouse.move(onBar[0] - 80, onBar[1] + 120, { steps: 6 });
				await expect(page.locator(".wm-dragging")).toHaveCount(1);
				// Given up: the frame must not have got this key.
				await page.keyboard.press("Escape");
				await expect(page.locator(".wm-dragging")).toHaveCount(0);
				await page.mouse.up();
				await expect(terminal).toHaveAttribute("data-state", "tiled");
			},
		],
		["edge", () => clickMiddle(terminal.locator(".wm-rz-s"))],
		[
			"border",
			() => clickMiddle(page.getByRole("separator", { name: /^Border/ })),
		],
	];
	let typed = "";
	for (const [way, press] of ways) {
		await field.click();
		await page.keyboard.type("x");
		typed += "x";
		await expect(field, way).toHaveValue(typed);
		// The page hears nothing of a click inside the frame.
		await expect(terminal, way).toHaveClass(/is-focus/);
		await press();
		// Within a moment, sooner than anyone types.
		await expect(terminal.locator(".xterm-helper-textarea"), way).toBeFocused();
		await page.keyboard.type(`echo ${way}`);
		await page.keyboard.press("Enter");
		await expect(
			terminal
				.locator(".xterm-rows > div")
				.filter({ hasText: new RegExp(`^${way}\\s*$`) }),
			way,
		).toHaveCount(1);
		await expect(field, way).toHaveValue(typed);
	}

	// On its own window's title bar a press leaves the cursor in the app.
	const own = await box(settings.getByRole("toolbar").first());
	const ownBar = [own.x + own.width * 0.62, own.y + 10] as const;
	// The window is behind, the cursor in its app: the press brings it forward and leaves the cursor where it is.
	await field.click();
	await expect(terminal).toHaveClass(/is-focus/);
	await page.mouse.click(...ownBar);
	await expect(settings).toHaveClass(/is-focus/);
	await page.keyboard.type("y");
	await expect(field).toHaveValue(`${typed}y`);
	await page.mouse.click(...ownBar);
	await page.keyboard.type("y");
	await expect(field).toHaveValue(`${typed}yy`);

	// A drag of it can still be given up with Escape: the cursor leaves the app for that.
	const before = await box(settings);
	await page.mouse.move(...ownBar);
	await page.mouse.down();
	await page.mouse.move(ownBar[0] - 80, ownBar[1] + 120, { steps: 6 });
	await expect(page.locator(".wm-dragging")).toHaveCount(1);
	await page.keyboard.press("Escape");
	await expect(page.locator(".wm-dragging")).toHaveCount(0);
	// Let go on the bar again: a release over the app is the app's own event.
	await page.mouse.move(...ownBar);
	await page.mouse.up();
	await expect.poll(() => box(settings)).toEqual(before);
	await expect(page.locator("iframe[title='Embedded app']")).not.toBeFocused();
	await expect
		.poll(() => settings.evaluate((el) => el.contains(document.activeElement)))
		.toBe(true);
});

test("a right click that is never let go, as on a Mac, leaves a message's text to be copied, then typing goes on", async ({
	page,
	server,
}) => {
	const { terminal } = await terminalInFront(page, server);
	await page.evaluate(() => {
		const message = document.createElement("p");
		message.textContent = "RIGHT-CLICKED";
		message.style.cssText = "position:fixed;top:60px;left:40px;z-index:999";
		document.body.append(message);
	});
	const at = await textBox(page.getByText("RIGHT-CLICKED"));
	const cdp = await page.context().newCDPSession(page);
	const rightPress = (x: number, y: number) =>
		cdp.send("Input.dispatchMouseEvent", {
			type: "mousePressed",
			button: "right",
			buttons: 2,
			clickCount: 1,
			x,
			y,
		});
	const typesInTerminal = async (word: string) => {
		await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
		await page.keyboard.type(`echo ${word}`);
		await page.keyboard.press("Enter");
		await expect(
			terminal
				.locator(".xterm-rows > div")
				.filter({ hasText: new RegExp(`^${word}\\s*$`) }),
		).toHaveCount(1);
	};
	await page.mouse.dblclick(at.x + 20, at.y + at.height / 2);
	await rightPress(at.x + 20, at.y + at.height / 2);
	await page.waitForTimeout(150);
	expect(await selected(page)).not.toBe("");
	// What Copy in the browser's own menu does.
	await page.evaluate(() => document.execCommand("copy"));
	await typesInTerminal("menu");

	const bar = await box(terminal.getByRole("toolbar").first());
	await rightPress(bar.x + bar.width * 0.62, bar.y + 10);
	await typesInTerminal("bar");
});

test("the layouts opened by right click give the terminal the keyboard back on Escape", async ({
	page,
	server,
}) => {
	const { terminal } = await terminalInFront(page, server);
	await terminal
		.getByRole("button", { name: "Maximize" })
		.click({ button: "right" });
	const layouts = page.getByRole("dialog", { name: /^Layouts for/ });
	await expect(layouts.locator(":focus")).toHaveCount(1);
	await page.keyboard.press("Escape");
	await expect(layouts).toHaveCount(0);
	await page.keyboard.type("echo back");
	await page.keyboard.press("Enter");
	await expect(
		terminal.locator(".xterm-rows > div").filter({ hasText: /^back\s*$/ }),
	).toHaveCount(1);
});

test.describe("with a finger", () => {
	test.use({ hasTouch: true });

	test("a swipe scrolls to the minimised windows, and an app's icon is still dragged onto a desktop", async ({
		page,
		server,
	}) => {
		await openTwo(page, server);
		const cdp = await page.context().newCDPSession(page);
		const swipe = async (
			from: { x: number; y: number },
			to: { x: number; y: number },
			hold = 0,
		) => {
			const send = (type: string, touchPoints: { x: number; y: number }[]) =>
				cdp.send("Input.dispatchTouchEvent", {
					type: type as "touchStart",
					touchPoints,
				});
			await send("touchStart", [from]);
			await page.waitForTimeout(hold);
			for (let i = 1; i <= 10; i++)
				await send("touchMove", [
					{
						x: from.x + ((to.x - from.x) * i) / 10,
						y: from.y + ((to.y - from.y) * i) / 10,
					},
				]);
			await send("touchEnd", []);
		};
		const middle = async (locator: Locator) => {
			const at = await box(locator);
			return { x: at.x + at.width / 2, y: at.y + at.height / 2 };
		};

		await dock(page).getByRole("button", { name: "All desktops" }).click();
		const overview = page.getByRole("dialog", { name: "All desktops" });
		await overview.getByRole("button", { name: "New desktop" }).click();
		await overview.getByRole("button", { name: "Done" }).click();
		await swipe(
			await middle(dockIcon(page, "Machines")),
			await middle(desk(page, 2)),
			300,
		);
		await expect(desk(page, 2)).toHaveAccessibleName(/Machines/);

		await page.setViewportSize({ width: 1280, height: 720 });
		await crowd(page);
		const mins = dock(page).locator(".dk-mins");
		const from = await middle(dock(page).locator(".dk.min").nth(2));
		await swipe(from, { x: from.x - 60, y: from.y });
		await expect
			.poll(() => mins.evaluate((el) => el.scrollLeft))
			.toBeGreaterThan(20);
		await expect(dock(page).locator(".dk.min")).toHaveCount(24);
	});
});

/** Drags a window by a part of its title bar that is no button and no tab. */
async function dragBar(page: Page, win: Locator, x: number, y: number) {
	const bar = await box(win.locator(".wm-bar"));
	const middleY = bar.y + bar.height / 2;
	const grab = await page.evaluate(
		({ left, right, top }) => {
			for (let at = right - 8; at > left + 80; at -= 6) {
				const under = document.elementFromPoint(at, top);
				if (
					under?.closest(".wm-bar") &&
					!under.closest("button, a, input, [data-no-drag], [role=tab]")
				)
					return at;
			}
			return null;
		},
		{ left: bar.x, right: bar.x + bar.width, top: middleY },
	);
	if (grab === null) throw new Error("no free spot on the title bar");
	await page.mouse.move(grab, middleY);
	await page.mouse.down();
	await page.mouse.move(x, y, { steps: 12 });
	await page.mouse.up();
}

test("a window dragged from one place to the next takes the whole of the new place, and the terminal's text follows", async ({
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
	const layer = await box(page.getByTestId("window-layer"));
	const whole = async () => {
		const at = await box(terminal);
		return [at.x, at.y, at.width, at.height].map(Math.round);
	};
	/** How far the text area ends from the window's right and bottom edge; it grows in whole cells. */
	const gaps = async () => {
		const win = await box(terminal);
		const text = await box(terminal.locator(".xterm-screen"));
		return {
			right: win.x + win.width - (text.x + text.width),
			bottom: win.y + win.height - (text.y + text.height),
		};
	};
	const follows = async (first: { right: number; bottom: number }) => {
		await expect
			.poll(async () => {
				const now = await gaps();
				return Math.max(
					Math.abs(now.right - first.right),
					Math.abs(now.bottom - first.bottom),
				);
			})
			.toBeLessThan(24);
	};

	await dragBar(page, terminal, layer.x + 1, layer.y + layer.height / 2);
	await expect(terminal).toHaveAttribute("data-state", "tiled");
	const left = await box(terminal);
	expect(left.x).toBeCloseTo(layer.x, 0);
	expect(left.width).toBeCloseTo(layer.width / 2, 0);
	// The text takes the window's new size a moment later.
	await expect.poll(async () => (await gaps()).bottom).toBeLessThan(80);
	const first = await gaps();

	await dragBar(
		page,
		terminal,
		layer.x + layer.width - 1,
		layer.y + layer.height / 2,
	);
	await expect
		.poll(whole)
		.toEqual(
			[left.x + left.width, left.y, left.width, left.height].map(Math.round),
		);
	await follows(first);

	await dragBar(page, terminal, layer.x + 1, layer.y + 1);
	await expect
		.poll(whole)
		.toEqual([left.x, left.y, left.width, left.height / 2].map(Math.round));
	await follows(first);
});
