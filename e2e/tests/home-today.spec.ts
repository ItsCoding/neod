import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Today tile of the Overview on the mock host: it is added from the gallery, makes the first to-do list, ticks with Undo,
// follows what is changed in another window, and opens what it shows.

// The server in one zone and the browser in another: the day is the server's.
test.use({
	reducedMotion: "reduce",
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,desktop,notes",
		TZ: "Europe/Berlin",
	},
	timezoneId: "America/New_York",
});

const DATA = { timeout: 30_000 };

const frameOf = (page: Page) => appFrame(page, "home");
const today = (page: Page): Locator =>
	frameOf(page).getByRole("region", { name: "Today", exact: true });

async function addTile(page: Page) {
	await gotoApp(page, "/home");
	await expect(
		frameOf(page).getByRole("region", { name: "CPU", exact: true }),
	).toBeVisible(DATA);
	// Not there by itself: an Overview stays as it is.
	await expect(today(page)).toHaveCount(0);
	await page.getByRole("button", { name: "Edit", exact: true }).first().click();
	await frameOf(page).getByRole("button", { name: "Add tile" }).click();
	// a panel beside a wide grid, a sheet on a phone
	const add = page
		.getByRole("complementary", { name: "Add tile" })
		.or(page.getByRole("dialog", { name: "Add tile" }));
	const card = add.getByRole("button", { name: "Add Today", exact: true });
	await card.scrollIntoViewIfNeeded();
	await card.click();
	await frameOf(page)
		.getByRole("region", { name: "Edit Overview" })
		.getByRole("button", { name: "Done" })
		.click();
	await today(page).scrollIntoViewIfNeeded();
}

const line = (page: Page) =>
	today(page).getByRole("textbox", { name: "Add a to-do for today" });

async function add(page: Page, title: string) {
	await line(page).fill(title);
	await line(page).press("Enter");
	await expect(line(page)).toHaveValue("");
	await expect(
		today(page).getByRole("link", { name: title, exact: true }),
	).toBeVisible();
}

test("the tile makes the first list, ticks one off with Undo, follows another window and opens the list", async ({
	page,
	server,
	context,
}) => {
	await firstRunSetup(page, server);
	await addTile(page);
	const tile = today(page);
	await expect(tile.getByText("No to-do list yet.")).toBeVisible();
	await expect(tile.getByText("Makes a new list “To-dos”")).toBeVisible();

	await add(page, "Water the plants");
	await expect(
		page.getByText("Made the list “To-dos” and added it for today"),
	).toBeVisible();
	await expect(tile.getByText("from 1 list")).toBeVisible();
	await expect(tile.getByText("Adds to “To-dos”")).toBeVisible();
	await add(page, "Put out the bin");

	await tile.getByRole("checkbox", { name: "Done: Put out the bin" }).click();
	const bin = tile.getByRole("link", { name: "Put out the bin" });
	await expect(bin).toHaveCount(0);
	await page.getByRole("button", { name: "Undo" }).click();
	await expect(bin).toBeVisible();
	await expect(
		tile.getByRole("checkbox", { name: "Done: Put out the bin" }),
	).not.toBeChecked();

	// Another window adds one: this one hears of it.
	const other = await context.newPage();
	await gotoApp(other, "/home");
	await today(other).scrollIntoViewIfNeeded();
	await add(other, "Call the sweep");
	await other.close();
	await page.bringToFront();
	await expect(
		tile.getByRole("link", { name: "Call the sweep" }),
	).toBeVisible();

	await today(page).getByRole("link", { name: "Call the sweep" }).click();
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}\?entry=[a-z0-9]{12}$/);
	// The list, with the to-do at its side; closing it leaves the list's address.
	const panel = page.getByRole("dialog", { name: "Entry in To-dos" });
	await expect(
		panel.getByRole("button", { name: "Name: Call the sweep" }),
	).toBeVisible();
	await panel.getByRole("button", { name: "Close" }).click();
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}$/);
	await expect(
		appFrame(page, "notes").getByRole("checkbox", {
			name: "Done: Call the sweep",
		}),
	).toBeVisible();
});

test("the tile asks for the to-dos once when it is drawn", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await addTile(page);
	let asked = 0;
	page.on("request", (request) => {
		if (/notes\.db\.todos(\?|$)/.test(request.url())) asked++;
	});
	await page.reload();
	await today(page).scrollIntoViewIfNeeded(DATA);
	await expect(line(page)).toBeVisible(DATA);
	await page.waitForLoadState("networkidle");
	expect(asked).toBe(1);
});
