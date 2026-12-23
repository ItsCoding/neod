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
