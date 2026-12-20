import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The app an href belongs to, as the app frame names it (`data-app-frame`): the first path segment (`/machines/web01` is
 * `machines`), or a web app's own ref (`svc:<routeId>`).
 */
function appOfHref(href: string): string {
	if (href.startsWith("svc:")) return href;
	return href.split(/[/?#]/).filter(Boolean)[0] ?? "home";
}

/** The frame of one app: in a window on the desktop, full screen on the phone (hidden apps keep theirs, out of sight). */
export const appFrame = (page: Page, app: string): Locator =>
	page.locator(`[data-app-frame="${app}"]`).first();

/** Opens the page address `href` and waits for the app of that href to be on screen, in the shell of the project's device. */
export async function gotoApp(page: Page, href: string): Promise<void> {
	await page.goto(href);
	await expect(appFrame(page, appOfHref(href))).toBeVisible();
}

/** The phone's dock. */
export const phoneDock = (page: Page): Locator =>
	page.getByRole("navigation", { name: "Dock" });

/** A button of the phone dock by its label ("Machines", "All apps"). */
export const dockButton = (page: Page, label: string): Locator =>
	phoneDock(page).getByRole("button", { name: label, exact: true });

/** Taps `label` in the phone dock. */
export async function openFromDock(page: Page, label: string): Promise<void> {
	await dockButton(page, label).click();
}
