import { expect, test } from "../fixtures/mock-server.ts";
import { phoneDock } from "../fixtures/native.ts";
import { firstRunSetup, signOut } from "../fixtures/session.ts";

// P-16: the shell queries (features, apps, preferences, what this network allows) are kept in sessionStorage per signed-in session,
// so a reload paints the dock and the start app from the cache while the network is still slow. `auth.me` is the one call a reload
// cannot skip (it carries the session's CSRF token), so only it is answered at once here.

const SLOW_MS = 6_000;

test("a reload paints the dock and the start app from the cache before the network answers", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	const dock = isMobile ? phoneDock(page) : page.locator(".wm-dock");
	await expect(dock).toBeVisible();
	// The cache is written at most once a second.
	await page.waitForFunction(() =>
		Object.keys(sessionStorage).some((key) =>
			key.startsWith("neo-query-cache:v1:"),
		),
	);

	await page.route("**/trpc/**", async (route) => {
		const procedures = new URL(route.request().url()).pathname
			.replace(/^\/trpc\//, "")
			.split(",");
		if (procedures.every((name) => name === "auth.me")) {
			await route.continue();
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
		await route.continue().catch(() => {});
	});

	const started = Date.now();
	await page.reload();
	await expect(dock).toBeVisible({ timeout: SLOW_MS / 2 });
	await expect(page.locator("[data-app-frame]").first()).toBeVisible({
		timeout: SLOW_MS / 2,
	});
	expect(Date.now() - started).toBeLessThan(SLOW_MS);
});

test("signing out drops the stored cache", async ({ page, server }) => {
	await firstRunSetup(page, server);
	await page.waitForFunction(() =>
		Object.keys(sessionStorage).some((key) =>
			key.startsWith("neo-query-cache:v1:"),
		),
	);
	// A logged-out page carries nothing of the owner in the browser.
	await signOut(page);
	await page.waitForFunction(
		() =>
			!Object.keys(sessionStorage).some((key) =>
				key.startsWith("neo-query-cache:v1:"),
			),
		undefined,
		{ timeout: 5_000 },
	);
});
