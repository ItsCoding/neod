import type { Page } from "@playwright/test";
import {
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	type MockServer,
	test,
} from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames, PASSWORD } from "../fixtures/session.ts";

// Sign-in to apps on the mock host: guests in the settings, and who may open an address (a machine's web address).
const FEATURES =
	"home,machines,settings,settings.network,gateway,app-login,machines.web-address,desktop,desktop.services";
test.use({ serverEnv: { NEO_FEATURES: FEATURES } });

const confirmDialog = (page: Page) =>
	page.getByRole("dialog", { name: "Confirm it's you" });

async function confirm(page: Page) {
	await confirmDialog(page).getByLabel("Password").fill(PASSWORD);
	await confirmDialog(page).getByRole("button", { name: "Confirm" }).click();
	await expect(confirmDialog(page)).toHaveCount(0);
}

/** A first run with names, the owner's own e-mail (guests need it) and the web address `app` of a machine. */
async function setUp(page: Page, server: MockServer) {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await gotoApp(page, "/settings/guests");
	await page.getByLabel("E-mail").last().fill("sam@example.com");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	const saved = page.getByText("Saved", { exact: true });
	await expect(confirmDialog(page).or(saved).first()).toBeVisible();
	if (await confirmDialog(page).isVisible()) await confirm(page);
	await expect(saved).toBeVisible();

	await gotoApp(page, "/machines/dev-debian-01/publishing");
	await page.getByRole("button", { name: "Add web address" }).click();
	await page.locator("#mch-web-name").fill("app");
	await page.getByLabel("Port", { exact: true }).fill("3000");
	await page.getByRole("button", { name: "Add web address" }).click();
	await expect(
		page.getByRole("button", { name: "No sign-in at neod" }),
	).toBeVisible({ timeout: 30_000 });
}

/** Adds the guest robin in the settings; the invitation link is on the page when this returns. */
async function addGuest(page: Page) {
	await gotoApp(page, "/settings/guests");
	await page
		.getByRole("button", { name: /^Add( guest)?$/ })
		.first()
		.click();
	const add = page.getByRole("dialog", { name: "Add guest" });
	await add.getByLabel("Name", { exact: true }).fill("Robin Example");
	await add.getByLabel("E-mail").fill("robin@example.com");
	await add.getByRole("button", { name: "Add and make link" }).click();
	const link = page
		.getByText(/invite#/)
		.or(page.locator('input[value*="invite#"]'));
	await expect(confirmDialog(page).or(link).first()).toBeVisible();
	if (await confirmDialog(page).isVisible()) await confirm(page);
	await expect(link.first()).toBeVisible();
}

/** The sign-in dialog of the machine's address, opened from its badge. */
async function openSignIn(page: Page, badge: string) {
	await gotoApp(page, "/machines/dev-debian-01/publishing");
	await page.getByRole("button", { name: badge, exact: true }).click();
	const dialog = page.getByRole("dialog", { name: /^Edit / });
	await expect(dialog).toBeVisible();
	return dialog;
}

/** Nothing on the page is wider than the window. */
const fitsWidth = (page: Page) =>
	page.evaluate(
		() => document.documentElement.scrollWidth <= window.innerWidth + 1,
	);

test("the owner adds a guest and copies the link", async ({
	page,
	server,
	context,
}) => {
	await context
		.grantPermissions(["clipboard-read", "clipboard-write"])
		.catch(() => undefined);
	await setUp(page, server);
	await addGuest(page);
	const link = page.getByRole("dialog").last();
	await link.getByRole("button", { name: /^Copy/ }).click();
	await page.keyboard.press("Escape");
	await gotoApp(page, "/settings/guests");
	await expect(page.getByText("Robin Example").first()).toBeVisible();
});

test("opening an address asks for the password", async ({ page, server }) => {
	await setUp(page, server);
	const dialog = await openSignIn(page, "No sign-in at neod");
	await dialog.getByRole("radio", { name: /Sign in with neod/ }).check();
	await dialog.getByRole("button", { name: "Save changes" }).click();
	await expect(dialog).toHaveCount(0);

	const again = await openSignIn(page, "Sign in with neod");
	await again.getByRole("radio", { name: /No sign-in at neod/ }).check();
	// what becomes open is said, with a tick where the app keeps a choice of guests
	const tick = again.getByRole("checkbox", { name: /open/i });
	if (await tick.count()) await tick.check();
	await again.getByRole("button", { name: "Save changes" }).click();
	await expect(confirmDialog(page)).toBeVisible();
	await confirm(page);
	await expect(again).toHaveCount(0);
});

test.describe("without sign-in to apps", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES:
				"home,machines,settings,settings.network,gateway,machines.web-address",
		},
	});

	test("there is no Guests section", async ({ page, server }) => {
		await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
		await gotoApp(page, "/settings");
		await expect(page.getByText("Network").first()).toBeVisible();
		await expect(page.getByRole("link", { name: "Guests" })).toHaveCount(0);
	});
});

test("guests and the sign-in dialog fit the width of the window", async ({
	page,
	server,
}) => {
	await setUp(page, server);
	await addGuest(page);
	await page.keyboard.press("Escape");
	await gotoApp(page, "/settings/guests");
	await expect(page.getByText("Robin Example").first()).toBeVisible();
	expect(await fitsWidth(page)).toBe(true);

	const dialog = await openSignIn(page, "No sign-in at neod");
	await dialog.getByRole("radio", { name: /Sign in with neod/ }).check();
	await expect(
		dialog.getByRole("heading", { name: "Guests you choose" }),
	).toBeVisible();
	expect(await fitsWidth(page)).toBe(true);
	expect(
		await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
	).toBe(true);
});
