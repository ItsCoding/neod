import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Activity > Disk use on the mock host: a machine that writes most, the box switch, rows that open, from a drive and back,
// a second box that is away, the first day, and that nothing scrolls sideways. Both projects (desktop and phone).
const FEATURES =
	"home,activity,machines,docker,terminal,terminal.vms,settings,settings.storage,desktop";

/** neod first asks the drives a moment after it starts. */
const FIRST_ROUND = { timeout: 15_000 };

async function expectNoSidewaysScroll(page: Page) {
	await expect
		.poll(() =>
			page.evaluate(() =>
				[...document.querySelectorAll(".use *")]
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

test.describe("two boxes, and a machine that writes most", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_BOX: "1",
			NEO_MOCK_DRIVE_HEALTH: "worn",
		},
	});

	test("the sentence, a row that opens, the ranges, the boxes, a drive and back", async ({
		page,
		server,
	}, info) => {
		const phone = info.project.name === "phone";
		await firstRunSetup(page, server);
		await gotoApp(page, "/activity/use");
		const activity = appFrame(page, "activity");
		await activity.getByRole("button", { name: "7 days" }).click();
		await expect(page).toHaveURL(/\/activity\/use\/local\?range=7$/);
		await expect(activity.locator(".use-say p")).toContainText(
			/^dev-debian-01 wrote about .* of the .* written in the last 7 days\./,
		);
		const rows = phone
			? activity.getByRole("list", { name: "Disk use by app" })
			: activity.getByRole("table", { name: "Disk use by app" });
		await expect(rows.getByText("All together")).toBeVisible();
		await expect(rows.getByText(/smaller ones$/)).toBeVisible();

		await activity
			.getByRole("button", { name: "Show dev-debian-01" })
			.click();
		await expect(rows.getByText("neod sees a machine only")).toBeVisible();
		await expect(
			rows.getByRole("link", { name: "Open terminal of dev-debian-01" }),
		).toBeVisible();
		await rows.getByRole("button", { name: /^immich/ }).click();
		await expect(rows.getByText("immich_postgres")).toBeVisible();
		await expectNoSidewaysScroll(page);

		await activity
			.getByRole("group", { name: "Box" })
			.getByRole("button", { name: "box-2" })
			.click();
		await expect(rows.getByText("media-server")).toBeVisible();
		await expect(rows.getByText("immich", { exact: true })).toHaveCount(0);

		// to the box's drive, and from its sheet back to who writes to it
		await activity
			.locator(".use-drives a")
			.first()
			.click(FIRST_ROUND);
		const sheet = page.getByRole("dialog");
		await expect(page).toHaveURL(/\/disk\/drives\/box-00000b02\/[0-9a-f]{16}$/);
		await sheet.getByRole("link", { name: /See which apps write/ }).click();
		await expect(page).toHaveURL(/\/activity\/use\/box-00000b02\?range=30$/);
		await expect(
			appFrame(page, "activity").getByRole("button", { name: "30 days" }),
		).toHaveAttribute("aria-pressed", "true");
		await expectNoSidewaysScroll(page);
	});
});

test.describe("a second box that does not answer", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_BOX: "1",
			NEO_MOCK_DRIVE_HEALTH: "boxoff",
		},
	});

	test("its stored numbers, and until when they go", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/activity/use/box-00000b02?range=30");
		const activity = appFrame(page, "activity");
		await expect(activity.getByText("box-2 is offline")).toBeVisible(
			FIRST_ROUND,
		);
		await expect(activity.getByText("media-server").first()).toBeVisible();
		await expectNoSidewaysScroll(page);
	});
});

test.describe("right after the install", () => {
	test.use({
		serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_DISK_USE: "fresh" },
	});

	test("the page says since when neod counts", async ({ page, server }) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/activity/use");
		const activity = appFrame(page, "activity");
		// the first reading, a few seconds after the start, is where the counting begins
		await expect(async () => {
			await page.reload();
			await expect(
				activity.getByText(/nothing older yet, so all three ranges/),
			).toBeVisible({ timeout: 3000 });
		}).toPass({ timeout: 30_000 });
		await expectNoSidewaysScroll(page);
	});
});
