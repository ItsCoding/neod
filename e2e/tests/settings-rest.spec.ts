import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, openFromDock } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The rest of Settings: the pages that are not built yet, This device, Finish setting up, Advanced, and the presets of
// Access by network. Both projects unless a test says otherwise.

test("a page that is not built yet says so and where to look today, and the search does not offer it", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/account");
	const settings = appFrame(page, "settings");
	await expect(
		settings.getByText("Under construction, coming soon"),
	).toBeVisible();
	// the link of the note, not the sidebar's
	await settings.locator('a[href="/settings/sign-in#change-password"]').click();
	await expect(settings.locator("#change-password")).toBeVisible();

	await gotoApp(page, "/settings/device");
	if (isMobile) {
		await openFromDock(page, "All apps");
		await page.getByRole("searchbox", { name: "Search apps" }).fill("firewall");
		await expect(
			page.getByRole("button", { name: /Firewall & ports/ }),
		).toHaveCount(0);
	} else {
		await page.keyboard.press("ControlOrMeta+k");
		await page.getByRole("combobox", { name: /Search apps/ }).fill("firewall");
		await expect(
			page.getByRole("option").filter({ hasText: "Firewall & ports" }),
		).toHaveCount(0);
	}
});

test("This device draws the card of this kind of device first and open", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/device");
	const agent = await page.evaluate(() => navigator.userAgent);
	const mine = /iPhone|iPad/.test(agent)
		? "Install on iPhone"
		: /Android/.test(agent)
			? "Install on Android"
			: "Install on a computer";
	const cards = appFrame(page, "settings").getByRole("region", {
		name: /^Install on /,
	});
	await expect(cards).toHaveCount(3);
	await expect(cards.first()).toHaveAccessibleName(mine);
	await expect(cards.first().getByRole("listitem").first()).toBeVisible();
	await expect(cards.nth(1).getByRole("listitem").first()).toBeHidden();
});

test("Finish setting up: a new server lists its open steps, a skipped one waits in the fold, and hidden stays away", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings");
	const settings = appFrame(page, "settings");
	// the phone's list has the short card on top; a wide window opens on the list itself
	if (isMobile)
		await settings.getByRole("link", { name: /^Finish setting up/ }).click();
	const list = settings.getByRole("region", { name: "Finish setting up" });
	await expect(list.getByText(/^\d of \d done$/)).toBeVisible();
	await expect(list.getByText("Checking…")).toHaveCount(0);
	// nothing is claimed: two-factor is off on a new server
	const second = list
		.locator(".set-step")
		.filter({ hasText: "Two-factor or a passkey" });
	await expect(second.getByText("Done")).toHaveCount(0);

	await list
		.getByRole("button", { name: "Skip: Two-factor or a passkey" })
		.click();
	await expect(list.getByText("Skipped (1)")).toBeVisible();
	await gotoApp(page, "/settings/setup");
	await expect(list.getByText("Skipped (1)")).toBeVisible();

	await list.getByRole("button", { name: "Hide" }).click();
	await page
		.getByRole("dialog", { name: "Hide Finish setting up?" })
		.getByRole("button", { name: "Hide", exact: true })
		.click();
	await expect(list).toHaveCount(0);
	await gotoApp(page, "/settings/setup");
	await expect(
		isMobile
			? settings.getByText("Account & security")
			: settings.getByRole("heading", { name: "Date, time & name", level: 1 }),
	).toBeVisible();
	await expect(
		settings.getByRole("link", { name: /^Finish setting up/ }),
	).toHaveCount(0);
});

test("Advanced shows neo.env read only, and no hidden value reaches the browser", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	// the made-up file is in the server's own folder, which is removed with it
	expect(existsSync(join(dirname(server.dbPath), "mock-neo.env"))).toBe(true);
	const answers: string[] = [];
	page.on("response", async (response) => {
		if (response.url().includes("settings.env.get"))
			answers.push(await response.text());
	});
	await gotoApp(page, "/settings/advanced");
	const card = appFrame(page, "settings").getByRole("region", {
		name: "neo.env",
	});
	await expect(card.getByRole("row", { name: /NEO_FEATURES/ })).toContainText(
		"home,",
	);
	await expect(
		card.getByRole("row", { name: /NEO_EXAMPLE_TOKEN/ }),
	).toContainText("hidden");
	expect(answers.length).toBeGreaterThan(0);
	for (const answer of answers)
		expect(answer).not.toContain("mock-token-that-stays-on-the-server");
});
