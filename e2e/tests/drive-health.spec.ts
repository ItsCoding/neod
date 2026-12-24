import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Disk > Drives with health on the mock host: the cards of both boxes, the sheet of a drive with its chart and table, the maker's
// rating, Home's item, and that nothing scrolls sideways. `NEO_MOCK_DRIVE_HEALTH` picks the situation. Both projects (desktop and
// phone).
const FEATURES = "home,machines,terminal,settings,settings.storage,desktop";

/** neod first asks the drives a moment after it starts. */
const FIRST_ROUND = { timeout: 15_000 };

/** Every element of the page's drives and of an open sheet ends inside the screen (a sheet slides in first). */
async function expectNoSidewaysScroll(page: Page) {
	await expect
		.poll(() =>
			page.evaluate(() =>
				[...document.querySelectorAll(".dsk-sections *, [role=dialog] *")]
					.filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
					.map((el) => `${el.tagName}.${el.getAttribute("class")}`),
			),
		)
		.toEqual([]);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - innerWidth,
		),
	).toBeLessThanOrEqual(0);
}

test.describe("two boxes, and a drive that does not say how worn it is", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_BOX: "1",
			NEO_MOCK_DRIVE_HEALTH: "nowear",
		},
	});

	test("the list by box, the sheet with its table, and the maker's rating", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk/drives");
		const disk = appFrame(page, "disk");

		const second = disk.getByRole("region", { name: "Drives on box-2" });
		await expect(second.getByText("Healthy")).toBeVisible(FIRST_ROUND);
		// another box's drive is only looked at
		await expect(second.getByRole("table")).toHaveCount(0);

		const card = disk.locator(".card").filter({ hasText: "WDC WD20EFRX" });
		// not before it was asked: until then its temperature is "Not reported" as well
		await expect(card.getByText("Healthy")).toBeVisible(FIRST_ROUND);
		await expect(card.getByText("Not reported")).toBeVisible();
		await expectNoSidewaysScroll(page);

		// the sheet, at its own address
		const details = card.getByRole("button", { name: "Health details" });
		await details.click();
		await expect(page).toHaveURL(/\/disk\/drives\/local\/[^/]+$/);
		const sheet = page.getByRole("dialog");
		await sheet.getByRole("button", { name: "Show as table" }).click();
		await expect(
			sheet.getByRole("table", { name: "Written per day" }).getByRole("row"),
		).toHaveCount(31);
		await sheet.getByText("All values from the drive").click();
		await expect(
			sheet.getByRole("table", { name: "All values from the drive" }),
		).toBeVisible();
		await expectNoSidewaysScroll(page);
		await sheet.getByRole("button", { name: "Close" }).click();
		await expect(sheet).toHaveCount(0);
		await expect(page).toHaveURL(/\/disk\/drives$/);

		// the rating gives the drive a time left
		await card
			.getByRole("button", { name: "Type in the maker's rating…" })
			.click();
		const rating = page.getByRole("dialog", { name: "Maker's rating" });
		await rating
			.getByLabel("How much the maker says may be written, in TB")
			.fill("600");
		await rating.getByRole("button", { name: "Save" }).click();
		await expect(rating).toHaveCount(0);
		await expect(
			card.getByText(/maker's rating you typed in \(600 TB\)/),
		).toBeVisible();
	});
});

test.describe("a failing drive", () => {
	test.use({
		serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_DRIVE_HEALTH: "failing" },
	});

	test("Home's item opens the drive's sheet; the card raises the alarm", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		// the item is there once neod has asked the drives
		await gotoApp(page, "/disk/drives");
		const disk = appFrame(page, "disk");
		await expect(disk.getByRole("alert")).toContainText(
			"This drive is failing",
			FIRST_ROUND,
		);
		await expectNoSidewaysScroll(page);

		await gotoApp(page, "/home");
		const item = appFrame(page, "home")
			.getByRole("region", { name: "Needs attention" })
			.getByRole("listitem")
			.filter({ hasText: "is failing" });
		await item.getByRole("link", { name: /Open/ }).click(FIRST_ROUND);
		await expect(page).toHaveURL(/\/disk\/drives\/local\/[^/]+$/);
		await expect(page.getByRole("dialog")).toContainText(
			"Copy your files off this drive now",
		);
		await expectNoSidewaysScroll(page);
	});
});
