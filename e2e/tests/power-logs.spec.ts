import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// Settings > Power & services and Settings > Logs & audit on the mock host, with a second box ("box-2": the real agent as a child process,
// the mock helper behind it). The mock host stays on whatever it is told; its box gets a new start after a few seconds. Both projects
// (desktop and phone) run every test.
test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,docker,terminal,settings,updates,desktop",
		NEO_MOCK_BOX: "1",
	},
});

/** The filters of a card: on the page, on a phone behind their button. `close` puts the sheet away again. */
async function filters(
	page: Page,
	card: Locator,
	name: string,
	phone: boolean,
): Promise<{ at: Locator; close: () => Promise<void> }> {
	if (!phone)
		return { at: card.getByRole("search", { name }), close: async () => {} };
	await card.getByRole("button", { name: /^Filters/ }).click();
	const at = page.getByRole("dialog", { name });
	return {
		at,
		close: async () => {
			await at.getByRole("button", { name: "Show", exact: true }).click();
			await expect(at).toHaveCount(0);
		},
	};
}

test("restarts the second box: what stops, its name, the password, and the way back", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/power");
	const settings = appFrame(page, "settings");
	await expect(settings.getByText("Running for")).toBeVisible();
	await settings
		.getByRole("group", { name: "Box" })
		.getByRole("button", { name: "box-2" })
		.click();
	await expect(settings.getByText("neod's services on box-2")).toBeVisible();
	await expect(page).toHaveURL(/\/settings\/power\?box=box-/);

	await settings.getByRole("button", { name: "Restart…", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Restart box-2?" });
	await expect(dialog.getByText("What stops")).toBeVisible();
	await expect(
		dialog.getByText(/This server and what runs on it/),
	).toBeVisible();
	const go = dialog.getByRole("button", { name: "Restart", exact: true });
	await expect(go).toHaveAttribute("aria-disabled", "true");
	for (const tick of await dialog.getByRole("checkbox").all())
		await tick.check();
	await dialog.getByLabel("Type box-2 to confirm").fill("box-2");
	await go.click();
	await confirmWithPassword(page);

	const run = page.getByRole("dialog", { name: "Restart of box-2" });
	await expect(run).toBeVisible();
	await expect(run.getByText(/box-2 is back after/)).toBeVisible({
		timeout: 60_000,
	});
	await run.getByRole("button", { name: "Close" }).last().click();

	// who did it is in the list
	await gotoApp(page, "/settings/logs");
	await expect(
		settings
			.getByRole("list", { name: "Who did what" })
			.getByText("Asked for a restart"),
	).toBeVisible();
});

test("this server: a cover while it is told to restart, and the reason when it stays on", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/power");
	const settings = appFrame(page, "settings");
	await settings.getByRole("button", { name: "Restart…", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: /^Restart .+\?$/ });
	const field = dialog.getByLabel(/^Type .+ to confirm$/);
	await expect(field).toBeVisible();
	const name = ((await dialog.locator("h2").textContent()) ?? "")
		.replace(/^Restart /, "")
		.replace(/\?$/, "");
	await field.fill(name);
	await dialog.getByRole("button", { name: "Restart", exact: true }).click();
	await confirmWithPassword(page);
	const cover = page.getByRole("alertdialog", {
		name: `${name} is restarting`,
	});
	await expect(cover).toBeVisible({ timeout: 60_000 });
	// the mock host does not go: the page is not left under the cover
	await expect(cover).toHaveCount(0, { timeout: 30_000 });
	await expect(
		page.getByText(/told to restart, but it is still on/).first(),
	).toBeVisible();
});

test("a service is restarted, and its log opens from its row", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/power");
	const settings = appFrame(page, "settings");
	const helper = settings.getByRole("listitem", { name: "Root helper" });
	await expect(helper.getByText("Running", { exact: true })).toBeVisible();
	await helper.getByRole("button", { name: "Restart Root helper" }).click();
	await page
		.getByRole("dialog", { name: "Restart Root helper?" })
		.getByRole("button", { name: "Restart", exact: true })
		.click();
	await expect(helper.getByText(/^Restarted today/)).toBeVisible({
		timeout: 30_000,
	});
	await helper.getByRole("link", { name: "Show log of Root helper" }).click();
	await expect(page).toHaveURL(/\/settings\/logs\?source=helper$/);
	await expect(
		settings
			.getByRole("list", { name: "System log" })
			.getByText(/op=apt\.status/)
			.first(),
	).toBeVisible();
});

test("the log: search, older lines, live and the file", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/logs");
	const settings = appFrame(page, "settings");
	const card = settings.locator(".lg-card").first();
	const lines = card.getByRole("list", { name: "System log" });
	await expect(lines.getByRole("listitem").first()).toBeVisible();
	await expect(card.getByText(/can still hold private things/)).toBeVisible();

	const all = await filters(page, card, "What of the log is shown", isMobile);
	await all.at.getByLabel("From", { exact: true }).selectOption("all");
	await all.at.getByLabel("How serious").selectOption("7");
	await all.close();
	await expect(card.getByText(/^200 lines, newest first/)).toBeVisible();
	await card.getByRole("button", { name: "Show older lines" }).click();
	await expect(card.getByText(/^400 lines, newest first/)).toBeVisible();

	// a secret is a mark, and the line says so
	const hidden = lines.getByRole("button").filter({ hasText: "[hidden]" });
	await hidden.first().click();
	await expect(
		lines.getByText("1 value that looked like a secret was hidden."),
	).toBeVisible();

	const search = await filters(
		page,
		card,
		"What of the log is shown",
		isMobile,
	);
	await search.at.getByLabel("Search").fill("certificate");
	await search.at.getByRole("button", { name: "Search" }).click();
	await search.at.getByLabel("Live").click({ force: true });
	await search.close();
	await expect(card.getByText(/newest first · live$/)).toBeVisible();
	await expect(lines.getByText(/failed to obtain/).first()).toBeVisible();
	await expect(lines.getByText(/op=apt\.status/)).toHaveCount(0);

	const saving = page.waitForEvent("download");
	await card.getByRole("button", { name: "Download" }).click();
	const file = await saving;
	expect(file.suggestedFilename()).toMatch(/^neod-log-.+\.txt$/);
	expect(readFileSync(await file.path(), "utf8")).toContain(
		"failed to obtain certificate",
	);
});

test("who did what: a filter, an entry, a copy, and how long it is kept", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/logs");
	const settings = appFrame(page, "settings");
	const card = settings.locator(".lg-card").nth(1);
	const list = card.getByRole("list", { name: "Who did what" });
	await expect(list.getByRole("listitem").first()).toBeVisible();

	const kinds = await filters(page, card, "Which entries are shown", isMobile);
	await kinds.at.getByRole("button", { name: "Backups" }).click();
	await kinds.close();
	await expect(card.getByText("Nothing matches")).toBeVisible();
	await card.getByRole("button", { name: "Clear the filters" }).click();
	const entry = list.getByRole("button").first();
	await entry.click();
	await expect(entry).toHaveAttribute("aria-expanded", "true");
	await expect(
		card.getByRole("button", { name: "Copy as JSON" }),
	).toBeVisible();

	await card.getByRole("button", { name: "Save a copy…" }).click();
	const dialog = page.getByRole("dialog", { name: "Save a copy" });
	const saving = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Save", exact: true }).click();
	expect((await saving).suggestedFilename()).toMatch(/\.csv$/);

	await card.getByLabel("Entries are kept for").selectOption("90");
	const less = page.getByRole("dialog", {
		name: "Keep entries for only 90 days?",
	});
	await less.getByRole("button", { name: "Keep less" }).click();
	await confirmWithPassword(page);
	await expect(card.getByLabel("Entries are kept for")).toHaveValue("90");
});
