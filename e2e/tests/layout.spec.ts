import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The shell has no maximum width: the menu bar and the window layer span the window, a maximized app fills it, and what an app
// shows uses the whole width of its column (a padding of 18 px at each side of the window body and of the app's main column).
// Text-heavy pages (Settings) keep a readable column of about 960 px; tables, logs, lists and the machine console use the
// whole column.
const SIZES = [
	{ width: 1920, height: 1080 },
	{ width: 1280, height: 720 },
] as const;
const BODY_PAD = 18;
const MAIN_PAD = 18;
const READABLE = 960;

async function box(page: Page, selector: string) {
	const found = await page.locator(selector).first().boundingBox();
	if (!found) throw new Error(`${selector} is not on the page`);
	return found;
}

/** The window of an app, maximized: it fills the window layer above the Dock. */
async function maximize(page: Page, app: string) {
	const win = page.locator(`section.wm-win[data-app="${app}"]`);
	await expect(win).toBeVisible();
	await win.getByRole("button", { name: "Maximize" }).click();
	await expect(win).toHaveAttribute("data-state", "maximized");
	return win;
}

/** The main column of the app (the part right of its sidebar) and the width its content may use. */
async function mainColumn(page: Page, app: string) {
	const main = await box(page, `[data-app-frame="${app}"] .nx-main`);
	return { ...main, inner: main.width - 2 * MAIN_PAD };
}

/** The shell's bands: the menu bar and the window layer start at the left edge and end at the right one. */
async function expectFullWidthShell(page: Page, width: number) {
	for (const selector of [".wm-menubar", ".wm-windows"]) {
		const b = await box(page, selector);
		expect(b.x, `${selector} left`).toBe(0);
		expect(Math.round(b.width), `${selector} width`).toBe(width);
	}
	// The account button is the last thing of the menu bar, a few pixels from the right edge.
	const account = await box(page, ".wm-menubar [aria-label='Account menu']");
	expect(Math.round(account.x + account.width)).toBeLessThanOrEqual(width);
	expect(Math.round(account.x + account.width)).toBeGreaterThan(width - 24);
	// The Dock is centered under the windows.
	const dock = await box(page, ".wm-dock");
	expect(Math.abs(dock.x + dock.width / 2 - width / 2)).toBeLessThanOrEqual(1);
}

for (const size of SIZES) {
	test.describe(`${size.width}x${size.height}`, () => {
		test.beforeEach(({ isMobile }) => {
			test.skip(Boolean(isMobile), "desktop project only");
		});

		test("menu bar and window layer span the window; a maximized Overview uses the whole width", async ({
			page,
			server,
		}, testInfo) => {
			await page.setViewportSize(size);
			await firstRunSetup(page, server);
			await expect(
				page.getByRole("heading", { name: "All systems operational" }),
			).toBeVisible();
			await expectFullWidthShell(page, size.width);
			const win = await maximize(page, "home");
			const frame = await box(page, '[data-app-frame="home"]');
			const body = await win.boundingBox();
			expect(Math.round(body?.width ?? 0)).toBe(size.width);
			expect(Math.round(frame.x)).toBe(BODY_PAD);
			expect(Math.round(frame.width)).toBe(size.width - 2 * BODY_PAD);
			await page.screenshot({
				path: testInfo.outputPath(`home-${size.width}.png`),
			});
		});

		test("the machine list is a table over the whole width of the app's column", async ({
			page,
			server,
		}, testInfo) => {
			await page.setViewportSize(size);
			await firstRunSetup(page, server);
			await page.goto("/machines");
			const table = page.getByRole("table").first();
			await expect(table).toBeVisible();
			await maximize(page, "machines");
			const main = await mainColumn(page, "machines");
			const b = await table.boundingBox();
			// inside the 1 px borders of its card
			expect(Math.abs((b?.width ?? 0) - main.inner)).toBeLessThanOrEqual(2);
			await page.screenshot({
				path: testInfo.outputPath(`machines-${size.width}.png`),
			});
		});

		test("the machine console and the Fit mode use the whole width of the column", async ({
			page,
			server,
		}, testInfo) => {
			await page.setViewportSize(size);
			await firstRunSetup(page, server);
			await page.goto("/machines/dev-debian-01/console");
			const screen = page.getByRole("region", {
				name: "Screen of dev-debian-01",
			});
			await expect(screen).toHaveAttribute("data-state", "live", {
				timeout: 15_000,
			});
			await expectFullWidthShell(page, size.width);
			await maximize(page, "machines");
			const main = await mainColumn(page, "machines");
			const stage = await screen.boundingBox();
			expect(Math.abs((stage?.width ?? 0) - main.inner)).toBeLessThanOrEqual(2);
			// Fit: the canvas scales to the stage, keeps the 4:3 shape of the fake 800x600 screen and never overflows it.
			const canvas = screen.locator("canvas");
			await expect(canvas).toBeVisible();
			const fit = await canvas.boundingBox();
			const stageBox = stage as NonNullable<typeof stage>;
			expect(fit?.width ?? 0).toBeLessThanOrEqual(stageBox.width + 1);
			expect(fit?.height ?? 0).toBeLessThanOrEqual(stageBox.height + 1);
			expect(
				Math.abs((fit?.width ?? 0) / (fit?.height ?? 1) - 800 / 600),
			).toBeLessThan(0.02);
			// The page does not scroll sideways at any size.
			expect(
				await page.evaluate(
					() =>
						document.documentElement.scrollWidth <=
						document.documentElement.clientWidth,
				),
			).toBe(true);
			await page.screenshot({
				path: testInfo.outputPath(`console-${size.width}.png`),
			});
		});

		test("Settings keeps a readable column of about 960 px", async ({
			page,
			server,
		}, testInfo) => {
			await page.setViewportSize(size);
			await firstRunSetup(page, server);
			await page.goto("/settings/sign-in");
			await expect(
				page.getByRole("heading", { name: "Sign-in security", level: 1 }),
			).toBeVisible();
			await expectFullWidthShell(page, size.width);
			await maximize(page, "settings");
			const main = await mainColumn(page, "settings");
			const column = await box(page, ".set");
			expect(Math.round(column.width)).toBe(
				Math.round(Math.min(READABLE, main.inner)),
			);
			// centred in the app's column
			expect(
				Math.abs(column.x + column.width / 2 - (main.x + main.width / 2)),
			).toBeLessThanOrEqual(2);
			await page.screenshot({
				path: testInfo.outputPath(`settings-${size.width}.png`),
			});
		});

		test("the new-machine form is a centred readable column", async ({
			page,
			server,
		}) => {
			await page.setViewportSize(size);
			await firstRunSetup(page, server);
			await page.goto("/machines/new");
			await expect(page.locator(".mch-wiz")).toBeVisible();
			await maximize(page, "machines");
			const main = await mainColumn(page, "machines");
			const column = await box(page, ".mch-wiz");
			expect(Math.round(column.width)).toBe(
				Math.round(Math.min(READABLE, main.inner)),
			);
			expect(
				Math.abs(column.x + column.width / 2 - (main.x + main.width / 2)),
			).toBeLessThanOrEqual(2);
		});
	});
}
