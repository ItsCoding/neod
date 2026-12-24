import type { Page } from "@playwright/test";
import { DOCKER_FEATURES, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Every address Settings has ever had: saved window layouts, bookmarks and sent messages still use the old ones. Each opens the
// page that holds its part today, with the cards that were on it. Both projects.
test.use({
	serverEnv: {
		NEO_FEATURES: `${DOCKER_FEATURES},vscode,assistant,updates,activity,desktop`,
	},
});

const path = (page: Page) => new URL(page.url()).pathname;

/** The old address, the address it ends on, and section headings that must be there (the cards of the old page). */
const MOVED: [from: string, to: string, headings: string[]][] = [
	[
		"/settings/security",
		"/settings/sign-in",
		["Two-factor sign-in", "Passkeys", "Devices"],
	],
	["/settings/api-tokens", "/settings/keys", ["SSH key vault", "API tokens"]],
	["/settings/network", "/settings/names", ["Internal DNS & gateway"]],
	["/settings/system", "/settings/about", ["This server", "Features", "Jobs"]],
	["/settings/desktop", "/settings/appearance", ["Appearance", "Dock"]],
];

/** Pages that stayed where they were. */
const STAYED = [
	"/settings/appearance",
	"/settings/device",
	"/settings/access",
	"/settings/cloudflare",
	"/settings/docker",
	"/settings/boxes",
	"/settings/updates",
	"/settings/notifications",
	"/settings/about",
];

/** The pages that are new: the parts of the old ones. */
const NEW = [
	"/settings/sign-in",
	"/settings/keys",
	"/settings/names",
	"/settings/tailscale",
	"/settings/terminal",
];

test("each old address opens the page that holds its part now", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server, { names: "skip" });
	for (const [from, to, headings] of MOVED) {
		await gotoApp(page, from);
		await expect.poll(() => path(page), from).toBe(to);
		const settings = appFrame(page, "settings");
		for (const name of headings)
			await expect(
				settings.getByRole("heading", { name, exact: true }).first(),
				`${from}: ${name}`,
			).toBeVisible();
	}
});

test("the addresses that stayed and the new ones open their own page", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server, { names: "skip" });
	for (const href of [...STAYED, ...NEW]) {
		await gotoApp(page, href);
		await expect(appFrame(page, "settings").locator(".set")).toBeVisible();
		await expect.poll(() => path(page), href).toBe(href);
		await expect(page.getByText("This page does not exist.")).toHaveCount(0);
	}
});

test("the old addresses of parts that moved into other apps still open them", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server, { names: "skip" });
	for (const [from, to, app] of [
		["/settings/connectivity", "/network/automation", "network"],
		["/settings/storage", "/disk/nas", "disk"],
		["/settings/backups", "/backups", "backups"],
	] as const) {
		await page.goto(from);
		await expect(appFrame(page, app)).toBeVisible();
		await expect.poll(() => path(page), from).toBe(to);
	}
});

test("the old API tokens address lands on the tokens, further down Keys & tokens", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server, { names: "skip" });
	await gotoApp(page, "/settings/api-tokens");
	const tokens = appFrame(page, "settings").getByRole("region", {
		name: "API tokens",
	});
	await expect(tokens.getByRole("button", { name: "New token" })).toBeVisible();
	await expect(
		tokens.getByRole("heading", { name: "API tokens", exact: true }),
	).toBeInViewport();
	// where the eye goes, the keyboard and the screen reader go too
	await expect(tokens).toBeFocused();
});

test("after a reload, the tokens in a window behind leave the front window its focus", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "windows are the desktop's");
	await firstRunSetup(page, server, { names: "skip" });
	await gotoApp(page, "/settings/api-tokens");
	const tokens = appFrame(page, "settings").getByRole("region", {
		name: "API tokens",
	});
	await expect(tokens).toBeFocused();
	const win = (app: string) =>
		page
			.getByRole("region", { name: new RegExp(`^${app}( — .+)?$`) })
			.and(page.locator("section.wm-win"));
	await page
		.getByRole("toolbar", { name: "Dock" })
		.getByRole("button", { name: "Machines", exact: true })
		.click();
	await expect(win("Machines")).toHaveClass(/is-focus/);
	await page.reload();
	// the page of the window behind is there again, with what it loads
	await expect(tokens.getByText("No API tokens")).toBeVisible();
	await expect(win("Machines")).toHaveClass(/is-focus/);
	await expect(win("Settings")).not.toHaveClass(/is-focus/);
	await expect(tokens).not.toBeFocused();
});

test("on the phone, Back from an old address is the list", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "the phone's way back");
	await firstRunSetup(page, server, { names: "skip" });
	await gotoApp(page, "/settings/security");
	const settings = appFrame(page, "settings");
	await expect.poll(() => path(page)).toBe("/settings/sign-in");
	await settings.getByRole("button", { name: "Back to Settings" }).click();
	await expect(settings.getByText("Account & security")).toBeVisible();
	await expect.poll(() => path(page)).toBe("/settings");
});

test("Disks opens the Disk app from Settings, and Settings stays where it was", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server, { names: "skip" });
	await gotoApp(page, "/settings");
	const settings = appFrame(page, "settings");
	if (isMobile)
		await settings
			.locator(".lrow")
			.filter({ has: page.getByText("Disks", { exact: true }) })
			.click();
	else await settings.getByRole("link", { name: "Disks" }).click();
	await expect(appFrame(page, "disk")).toBeVisible();
	await expect.poll(() => path(page)).toBe("/disk");
});
