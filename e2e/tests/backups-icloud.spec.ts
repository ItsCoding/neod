import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// The iCloud archive on the mock host, whose worker plays Apple: a code is asked for on the first sign-in, `000000` is wrong,
// and the password `wrong-password` is refused.

test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,machines,terminal,settings,settings.backups,docker,docker.backups",
	},
});

// Set NEO_ICLOUD_SHOTS to a folder to keep a screenshot of the Drive folders and of a running copy (for looking at).
const SHOTS = process.env.NEO_ICLOUD_SHOTS;
const shot = async (page: Page, name: string, isMobile: boolean) => {
	if (SHOTS)
		await page.screenshot({
			path: `${SHOTS}/${name}-${isMobile ? "phone" : "desktop"}.png`,
		});
};

/** Settings > iCloud > Connect, into a new folder; ends on the item's page, where the connection is tested. */
async function connect(page: Page, password: string, drive = false) {
	await gotoApp(page, "/backups/settings");
	await appFrame(page, "backups")
		.getByRole("button", { name: "Connect iCloud…" })
		.click();
	const dialog = page.getByRole("dialog", { name: "Connect iCloud" });
	await dialog.getByLabel("Apple ID", { exact: true }).fill("me@example.com");
	await dialog.getByLabel("Apple ID password").fill(password);
	await dialog.getByLabel("New folder in here").fill("family");
	await dialog.getByRole("button", { name: "Make folder" }).click();
	await expect(dialog.getByText("Archive folder:")).toContainText("family");
	await dialog.getByRole("checkbox", { name: /Hidden album/ }).check();
	if (drive)
		await dialog
			.getByRole("switch", { name: "iCloud Drive" })
			.check({ force: true });
	await dialog.getByRole("button", { name: "Connect and test" }).click();
	await confirmWithPassword(page);
	await expect(page).toHaveURL(/\/backups\/item\/icloud\/included/);
}

async function enterCode(page: Page, code: string) {
	const frame = appFrame(page, "backups");
	await frame.getByLabel("Apple verification code").fill(code);
	await frame.getByRole("button", { name: "Verify" }).click();
}

test("connect, enter Apple's code, copy, read the log, disconnect", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await connect(page, "a password");
	const frame = appFrame(page, "backups");

	await enterCode(page, "000000");
	await expect(frame.getByText("That code was not accepted")).toBeVisible();
	await enterCode(page, "123456");
	await expect(frame.getByText("Connection works")).toBeVisible({
		timeout: 30_000,
	});

	// no repository was ever set up: iCloud does not need one, and the sign-in of the test is used again
	await frame.getByRole("button", { name: "Back up now" }).first().click();
	const run = page.getByRole("dialog", { name: "Back up now" });
	await run.getByRole("button", { name: "Back up", exact: true }).click();
	await expect(run.getByText("The backup is ready")).toBeVisible({
		timeout: 60_000,
	});
	await run.getByRole("button", { name: "Done" }).click();
	const picture = join(server.dir, "icloud/family/Photos/2026/12/picture.jpg");
	expect(existsSync(picture)).toBe(true);

	await gotoApp(page, "/backups");
	const row = appFrame(page, "backups").locator(
		'[data-testid="bk-row"][data-item="icloud"]',
	);
	await expect(row).toHaveAttribute("data-state", "protected");
	await expect(row.getByRole("button", { name: /Restore/ })).toHaveCount(0);
	// what the copy saved, in a few words
	// the library and the Hidden album, a picture each
	await expect(row.getByTestId("bk-saved-line")).toContainText("2 pictures");

	// the page of the item says what the archive holds, and the Drive folders it has
	await gotoApp(page, "/backups/item/icloud/included");
	const saved = appFrame(page, "backups").getByTestId("bk-icloud-saved");
	await expect(saved).toContainText("What was saved");
	await expect(saved).toContainText("1 picture");
	await expect(saved).toContainText("Hidden photos");
	await expect(saved).toContainText("Favorites");
	await expect(saved).toContainText("Albums");
	// nothing in it runs out of the phone's width
	const overflow = await saved.evaluate(
		(el) => el.scrollWidth > el.clientWidth + 1,
	);
	expect(overflow).toBe(false);
	await shot(page, "icloud-saved", isMobile);

	await gotoApp(page, "/backups/item/icloud");
	const point = appFrame(page, "backups").getByTestId("bk-point").first();
	await expect(point).toHaveAttribute("data-result", "done");
	await point.getByRole("button", { name: /Show log/ }).click();
	await expect(point.getByText("Signed in", { exact: false })).toBeVisible();

	await gotoApp(page, "/backups/item/icloud/included");
	await appFrame(page, "backups")
		.getByRole("button", { name: "Disconnect…" })
		.click();
	await page
		.getByRole("dialog", { name: "Disconnect iCloud?" })
		.getByRole("button", { name: "Disconnect", exact: true })
		.click();
	await confirmWithPassword(page);
	await expect(
		appFrame(page, "backups").getByRole("button", { name: "Connect iCloud…" }),
	).toBeVisible();
	expect(existsSync(picture)).toBe(true);
});

test("a big library's summary lists 20 albums and 20 folders as text and stays inside the page", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await connect(page, "big-summary", true);
	const frame = appFrame(page, "backups");
	await enterCode(page, "123456");
	await expect(frame.getByText("Connection works")).toBeVisible({
		timeout: 30_000,
	});
	await frame.getByRole("button", { name: "Back up now" }).first().click();
	const run = page.getByRole("dialog", { name: "Back up now" });
	await run.getByRole("button", { name: "Back up", exact: true }).click();
	await expect(run.getByText("The backup is ready")).toBeVisible({
		timeout: 60_000,
	});
	await run.getByRole("button", { name: "Done" }).click();
	const saved = frame.getByTestId("bk-icloud-saved");
	await expect(saved).toContainText("12,480 pictures");
	await expect(saved).toContainText("5,204 files in 240 folders");
	await expect(saved).toContainText("+7 more");
	await expect(saved).toContainText("+6 more folders");
	// a name with markup is text
	await expect(saved).toContainText("<b>Summer</b> 2026");
	await expect(saved.locator("b")).toHaveCount(0);
	await expect(
		saved
			.getByRole("list", { name: "Drive folders saved" })
			.getByRole("listitem"),
	).toHaveCount(21);
	expect(
		await saved.evaluate((el) => el.scrollWidth > el.clientWidth + 1),
	).toBe(false);
	await shot(page, "icloud-saved-big", isMobile);
});

test("a refused password pauses the schedule until the owner signs in again", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await connect(page, "wrong-password");
	const frame = appFrame(page, "backups");
	await expect(
		frame.getByText("Sign in needed. The schedule is paused."),
	).toBeVisible({ timeout: 30_000 });

	await gotoApp(page, "/backups");
	await expect(
		appFrame(page, "backups").locator(
			'[data-testid="bk-row"][data-item="icloud"]',
		),
	).toHaveAttribute("data-state", "signin");

	await gotoApp(page, "/backups/item/icloud/included");
	await frame.getByRole("button", { name: "Sign in again…" }).click();
	const dialog = page.getByRole("dialog", { name: "Sign in to Apple" });
	await dialog.getByLabel("Apple ID password").fill("the right one");
	await dialog.getByRole("button", { name: "Sign in" }).click();
	await confirmWithPassword(page);
	await enterCode(page, "123456");
	await expect(frame.getByText("Connection works")).toBeVisible({
		timeout: 30_000,
	});
	await expect(frame.getByText("Sign in needed.")).toHaveCount(0);
});

test("the Drive folders are a list with a checkbox before each name, and the choice is saved", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await connect(page, "a password", true);
	const frame = appFrame(page, "backups");
	await enterCode(page, "123456");
	await expect(frame.getByText("Connection works")).toBeVisible({
		timeout: 30_000,
	});

	const list = frame.getByRole("list", { name: "Drive folders" });
	await expect(list.getByRole("listitem")).toHaveCount(2);
	// one row per folder: the checkbox sits left of its own name, and the rows do not share a line on a phone
	const boxes = list.getByRole("checkbox");
	const first = await boxes.nth(0).boundingBox();
	const label = await list.getByText("Documents").boundingBox();
	const second = await boxes.nth(1).boundingBox();
	expect(first && label && first.x + first.width <= label.x).toBe(true);
	expect(first && second && second.y >= first.y).toBe(true);
	await list.scrollIntoViewIfNeeded();
	await shot(page, "icloud-drive-folders", isMobile);

	await frame.getByRole("button", { name: "Select none" }).click();
	await expect(frame.getByText("0 of 2 selected")).toBeVisible();
	await boxes.nth(0).check();
	await frame.getByRole("button", { name: "Save the Drive choice" }).click();
	await confirmWithPassword(page);
	await expect(frame.getByText("Drive: Documents")).toBeVisible();
});

test("a copy shows its steps, a bar with the percent, the counts, and a Stop leaves nothing running", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await connect(page, "slow-copy");
	const frame = appFrame(page, "backups");
	await enterCode(page, "123456");
	await expect(frame.getByText("Connection works")).toBeVisible({
		timeout: 30_000,
	});

	await frame.getByRole("button", { name: "Back up now" }).first().click();
	const run = page.getByRole("dialog", { name: "Back up now" });
	await run.getByRole("button", { name: "Back up", exact: true }).click();

	// the mock stops half way through the photos and waits for a Stop; the dialog says where it is and can be closed
	await expect(run.getByText("Photos 2 of 4")).toBeVisible({ timeout: 30_000 });
	await run.getByRole("button", { name: "Close" }).last().click();

	const panel = frame.getByTestId("bk-icloud-run");
	await expect(panel.getByText("Photos 2 of 4")).toBeVisible();
	await expect(panel.getByRole("progressbar")).toHaveAttribute(
		"aria-valuenow",
		"50",
	);
	await expect(panel.getByText("2026-03")).toBeVisible();
	await expect(panel.getByText("Counting the photos")).toBeVisible();
	await expect(panel.getByText("Half of the photos are copied")).toBeVisible();
	await shot(page, "icloud-run", isMobile);

	await panel.getByRole("button", { name: "Stop" }).click();
	await expect(frame.getByTestId("bk-icloud-run")).toHaveCount(0);
});

test("many Drive folders get a filter, and the list keeps its rows", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await connect(page, "many-folders", true);
	const frame = appFrame(page, "backups");
	await enterCode(page, "123456");
	await expect(frame.getByText("Connection works")).toBeVisible({
		timeout: 30_000,
	});
	const list = frame.getByRole("list", { name: "Drive folders" });
	await expect(list.getByRole("listitem")).toHaveCount(14);
	const filter = frame.getByRole("searchbox", { name: "Filter folders" });
	await expect(filter).toBeVisible();
	await filter.fill("folder 1");
	await expect(list.getByRole("listitem")).toHaveCount(4);
	await list.scrollIntoViewIfNeeded();
	await shot(page, "icloud-drive-filter", isMobile);
	await frame.getByRole("button", { name: "Select none shown" }).click();
	await expect(frame.getByText("10 of 14 selected")).toBeVisible();
});
