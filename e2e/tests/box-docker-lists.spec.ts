import type { Locator, Page } from "@playwright/test";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Docker lists with a second box on the mock host (`NEO_MOCK_BOX=1`: "box-2", its real agent as a child of the dev server,
// with containers, images, a volume and a network of its own). Both projects (desktop and phone) run every test.
test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY, NEO_MOCK_BOX: "1" } });

/** A table row on desktop, a list row on the phone. */
const entry = (scope: Page | Locator, text: string): Locator =>
	scope
		.getByRole("row", { name: new RegExp(text) })
		.or(scope.locator(".lrow", { hasText: text }));

/** A menu entry of a kebab (a menu item on desktop, a button in the phone's sheet). */
const menuItem = (page: Page, name: string): Locator =>
	page
		.getByRole("menuitem", { name, exact: true })
		.or(page.getByRole("button", { name, exact: true }))
		// an entry that leads to a page is a link in the phone's sheet
		.or(page.getByRole("link", { name, exact: true }));

const boxFilter = (page: Page, box: RegExp): Locator =>
	page
		.getByRole("group", { name: "Filter by box" })
		.getByRole("button", { name: box });

/** Nothing of the page is wider than the window (390 px on the phone). */
async function fitsTheWindow(page: Page) {
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					document.documentElement.scrollWidth -
					document.documentElement.clientWidth,
			),
		)
		.toBeLessThanOrEqual(0);
}

test("containers of both boxes: chip, filter, and the box in an action and on the logs page", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/containers");
	const docker = appFrame(page, "docker");
	await expect(entry(docker, "uptime-web-1").first()).toContainText("box-2", {
		timeout: 20_000,
	});
	await expect(entry(docker, "jellyfin").first()).not.toContainText("box-2");
	await fitsTheWindow(page);

	await boxFilter(page, /^box-2/).click();
	await expect(entry(docker, "uptime-whoami-1").first()).toBeVisible();
	await expect(entry(docker, "jellyfin")).toHaveCount(0);

	// a shell in a box-2 container opens on its box
	await page.getByRole("button", { name: "Actions for uptime-web-1" }).click();
	await menuItem(page, "Open shell").first().click();
	await expect(page).toHaveURL(/\/terminal\/[\w-]+/);
	await expect(
		appFrame(page, "terminal").getByText("uptime-web-1").first(),
	).toBeVisible();

	await gotoApp(page, "/docker/containers");
	await boxFilter(page, /^box-2/).click();

	// the stop of a box-2 container names its box
	const sent = page.waitForRequest((r) =>
		r.url().includes("docker.containers.action"),
	);
	await page.getByRole("button", { name: "Actions for uptime-web-1" }).click();
	await menuItem(page, "Stop").first().click();
	expect((await sent).postData()).toContain("box-00000b02");

	await page.getByRole("button", { name: "Actions for uptime-web-1" }).click();
	await menuItem(page, "View logs").first().click();
	await expect(
		docker.getByRole("button", { name: "Open shell" }),
	).toBeVisible();
	await expect(docker.getByText("box-2", { exact: true })).toBeVisible();
	// a line that the container on box-2 printed (the history of another box takes a few seconds)
	await expect(docker.getByRole("log")).toContainText("web ready", {
		timeout: 20_000,
	});
});

test("images, volumes and networks: what only this server can do is off for box-2, with the reason", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	const docker = appFrame(page, "docker");

	await gotoApp(page, "/docker/images");
	await expect(
		entry(docker, "uptime-kuma").filter({ hasText: "box-2" }).first(),
	).toBeVisible({ timeout: 20_000 });
	await boxFilter(page, /^box-2/).click();
	await expect(entry(docker, "jellyfin")).toHaveCount(0);
	await fitsTheWindow(page);

	await gotoApp(page, "/docker/volumes");
	await boxFilter(page, /^box-2/).click();
	await expect(entry(docker, "uptime_data").first()).toBeVisible();
	await expect(
		docker.getByRole("button", { name: "New volume" }),
	).toHaveAttribute("aria-disabled", "true");
	await page.getByRole("button", { name: "Actions for uptime_data" }).click();
	await expect(
		menuItem(page, "Browse files (not on box-2 yet)").first(),
	).toBeVisible();
	await page.keyboard.press("Escape");
	await fitsTheWindow(page);

	await gotoApp(page, "/docker/networks");
	await boxFilter(page, /^box-2/).click();
	await page
		.getByRole("button", { name: "Actions for uptime_default" })
		.click();
	await expect(
		menuItem(page, "Delete network (not on box-2 yet)").first(),
	).toBeVisible();
	await fitsTheWindow(page);
});
