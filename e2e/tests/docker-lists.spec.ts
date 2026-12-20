import type { Locator, Page } from "@playwright/test";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY } });

/** A table row on desktop, a list row on the phone. */
const entry = (page: Page, text: string): Locator =>
	page
		.getByRole("row", { name: new RegExp(text) })
		.or(page.locator(".lrow", { hasText: text }));

/** The menu entry of a kebab (a menu item on desktop, a button in the phone's sheet). */
const menuItem = (page: Page, name: RegExp): Locator =>
	page.getByRole("menuitem", { name }).or(page.getByRole("button", { name }));

test("containers: the Problems filter shows the restarting container, a bulk stop asks once", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/containers");
	await expect(entry(page, "jellyfin").first()).toBeVisible();
	await page.getByRole("button", { name: "Problems" }).click();
	await expect(entry(page, "tracker").first()).toBeVisible();
	await expect(entry(page, "nextcloud-app-1")).toHaveCount(0);
	await page.getByRole("button", { name: "All", exact: true }).click();

	await page
		.getByRole("checkbox", { name: "Select vaultwarden" })
		.or(page.getByRole("checkbox", { name: /Select vaultwarden/ }))
		.first()
		.check({ force: true });
	await page
		.getByRole("toolbar", { name: "Bulk actions" })
		.getByRole("button", { name: "Stop" })
		.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("vaultwarden");
	await dialog.getByRole("button", { name: "Stop 1 container" }).click();
	await expect(entry(page, "vaultwarden").first()).toContainText("Stopped", {
		timeout: 15_000,
	});
});

test("containers: a stop shows the row as pending and ends in a toast that names the container", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/containers");
	await expect(entry(page, "jellyfin").first()).toBeVisible();
	// Hold the call back for a moment, so the pending state can be seen.
	await page.route("**/trpc/docker.containers.action*", async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		await route.continue().catch(() => {});
	});
	await page
		.getByRole("button", { name: "Actions for vaultwarden-vaultwarden-1" })
		.click();
	await menuItem(page, /^Stop$/)
		.first()
		.click();
	await expect(entry(page, "vaultwarden-vaultwarden-1").first()).toContainText(
		"Stopping…",
	);
	await expect(page.getByText("vaultwarden-vaultwarden-1 stopped")).toBeVisible(
		{
			timeout: 15_000,
		},
	);
	await expect(entry(page, "vaultwarden-vaultwarden-1").first()).toContainText(
		"Stopped",
	);
});

test("images: the one update is offered, redeploys through a job and then clears", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/images");
	// The server checks the registries by itself every six hours; the page can ask now.
	await page.getByRole("button", { name: "Check for updates" }).click();
	await expect(
		page.getByText("Update available for jellyfin/jellyfin"),
	).toBeVisible();
	await page
		.getByRole("button", { name: "Update and redeploy" })
		.first()
		.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: "Update and redeploy" }).click();
	await expect(
		dialog.getByText("jellyfin/jellyfin:10.10.3 is up to date"),
	).toBeVisible({ timeout: 30_000 });
	await dialog
		.getByRole("button", { name: "Close", exact: true })
		.last()
		.click();
	await page.reload();
	await expect(page.getByText("Update available for")).toHaveCount(0);
});

test("images: pruning unused images reports what was freed", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/images");
	await page.getByRole("button", { name: "Prune unused" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText("Reclaimable space")).toBeVisible();
	await dialog.getByRole("button", { name: /^Prune \d+ image/ }).click();
	await expect(dialog.getByText(/freed/)).toBeVisible();
	await dialog.getByRole("button", { name: "Done" }).click();
});

test("images: a registry login never shows its token again", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/images");
	await page.getByRole("button", { name: "Add registry" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Registry host").fill("registry.example.com");
	await dialog.getByLabel("Username").fill("user");
	const token = dialog.getByRole("textbox", { name: "Access token" });
	await token.fill("tok-123-secret");
	await expect(token).toHaveAttribute("type", "password");
	await dialog.getByRole("button", { name: "Add registry" }).click();
	await expect(
		page.getByText("registry.example.com", { exact: true }),
	).toBeVisible();
	await expect(page.getByText("tok-123-secret")).toHaveCount(0);
});

test("volumes: create a local volume, delete it by typing its name, a used one is refused", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/volumes");
	await expect(entry(page, "jellyfin_config").first()).toBeVisible();

	await page.getByRole("button", { name: "New volume" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Name").fill("scratch_data");
	await dialog.getByRole("button", { name: "Create volume" }).click();
	await expect(entry(page, "scratch_data").first()).toBeVisible();

	await page.getByRole("button", { name: "Actions for scratch_data" }).click();
	await menuItem(page, /Delete volume/)
		.first()
		.click();
	const confirm = page.getByRole("dialog");
	await confirm.getByLabel(/Type/).fill("scratch_data");
	await confirm.getByRole("button", { name: "Delete volume" }).click();
	await expect(entry(page, "scratch_data")).toHaveCount(0);

	await page
		.getByRole("button", { name: "Actions for jellyfin_config" })
		.click();
	await expect(menuItem(page, /In use by jellyfin/).first()).toBeDisabled();
});

test("networks: neo-proxy is managed by neod and cannot be deleted, a new network can", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/networks");
	await expect(entry(page, "neo-proxy").first()).toContainText(
		"managed by neod",
	);
	await page.getByRole("button", { name: "Actions for neo-proxy" }).click();
	await expect(menuItem(page, /Inspect/).first()).toBeVisible();
	await expect(menuItem(page, /Delete network/)).toHaveCount(0);
	await page.keyboard.press("Escape");

	await page.getByRole("button", { name: "New network" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Name").fill("shared-db");
	await dialog.getByLabel(/Subnet/).fill("8.8.8.0/24");
	await expect(
		dialog.getByRole("button", { name: "Create network" }),
	).toBeDisabled();
	await dialog.getByLabel(/Subnet/).fill("192.168.77.0/24");
	await dialog.getByRole("button", { name: "Create network" }).click();
	await expect(entry(page, "shared-db").first()).toBeVisible();

	await page.getByRole("button", { name: "Actions for shared-db" }).click();
	await menuItem(page, /Delete network/)
		.first()
		.click();
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Delete network" })
		.click();
	await expect(entry(page, "shared-db")).toHaveCount(0);
});

test("containers: View logs opens the container's own logs, named on each line", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/containers");
	await page.getByRole("button", { name: "Actions for tracker-app-1" }).click();
	// A menu item on desktop, a link in the phone's sheet.
	await page
		.getByRole("menuitem", { name: /View logs/ })
		.or(page.getByRole("link", { name: /View logs/ }))
		.click();
	// the container's screen: a hero over the logs, in the same window
	await expect(
		appFrame(page, "docker").getByRole("heading", {
			name: "tracker-app-1",
			level: 1,
		}),
	).toBeVisible();
	const log = page.getByRole("log", { name: "Log output" });
	await expect(log).toContainText("ECONNREFUSED db:5432", { timeout: 15_000 });
	await expect(
		log.locator(".dkr-ll .c", { hasText: "tracker-app-1" }).first(),
	).toBeVisible();
});

test("images: the toolbar buttons fit the width of the page", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/images");
	await expect(
		page.getByRole("button", { name: "Check for updates" }),
	).toBeVisible();
	// A page wider than the screen makes a phone zoom out, and dialogs then sit below the visible area.
	const widths = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		view: document.documentElement.clientWidth,
	}));
	expect(widths.scroll).toBeLessThanOrEqual(widths.view);
});

test("volumes: Browse files shows the folders of a volume read only and downloads a file", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/volumes");
	await page
		.getByRole("button", { name: "Actions for jellyfin_config" })
		.click();
	await menuItem(page, /Browse files/)
		.first()
		.click();
	const dialog = page.getByRole("dialog", { name: "Files in jellyfin_config" });
	await expect(dialog.getByText(/Read only/)).toBeVisible();
	await dialog.getByRole("button", { name: "config", exact: true }).click();
	await expect(dialog.getByText("system.xml")).toBeVisible();
	// a name that looks like a secret says it will ask for a fresh login
	await expect(dialog.getByText("Asks for a fresh login")).toBeVisible();
	const download = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Download system.xml" }).click();
	expect((await download).suggestedFilename()).toBe("system.xml");
});
