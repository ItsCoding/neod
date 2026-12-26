import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Activity of the second box on the mock host (`NEO_MOCK_BOX=1`: a second box "box-2" whose agent runs in the same
// process). Both projects (desktop and phone) run every test.
const FEATURES = "home,machines,terminal,settings,docker,desktop,activity";
const BOX = "box-00000b02";

// the box says hello a moment after the server starts, and its numbers come in rounds
const FIRST_ROUND = { timeout: 25_000 };

async function expectNoSidewaysScroll(page: Page): Promise<void> {
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - innerWidth,
		),
	).toBeLessThanOrEqual(0);
}

test.describe("one computer", () => {
	test.use({ serverEnv: { NEO_FEATURES: FEATURES } });

	test("no switch on Activity and no list of computers on Home", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/activity");
		const activity = appFrame(page, "activity");
		await expect(activity.getByLabel("The host now")).toBeVisible(FIRST_ROUND);
		await expect(activity.getByRole("group", { name: "Box" })).toHaveCount(0);
		await gotoApp(page, "/home");
		await expect(page.getByRole("list", { name: "Computers" })).toHaveCount(0);
	});
});

test.describe("a second box", () => {
	test.use({ serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_BOX: "1" } });

	test("is chosen with a switch, and the choice holds from tab to tab", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/activity");
		const activity = appFrame(page, "activity");
		const boxes = activity.getByRole("group", { name: "Box" });
		await expect(boxes.getByRole("button")).toHaveCount(2, FIRST_ROUND);
		await expect(boxes.getByRole("button").first()).toHaveAttribute(
			"aria-pressed",
			"true",
		);

		// by keyboard: the chips are buttons like those of other apps
		const second = boxes.getByRole("button", { name: "box-2" });
		await second.focus();
		await page.keyboard.press("Enter");
		await expect(second).toHaveAttribute("aria-pressed", "true");
		await expect(page).toHaveURL(new RegExp(`/activity\\?box=${BOX}$`));
		await expect(activity.getByLabel("box-2 now")).toBeVisible(FIRST_ROUND);
		await expect(activity.getByLabel("The host now")).toHaveCount(0);
		await expect(activity.getByText("box-2 over time")).toBeVisible();
		await expectNoSidewaysScroll(page);

		const sections = activity.getByRole("navigation", {
			name: "Activity sections",
		});
		await sections
			.getByRole("link", { name: "Processes", exact: true })
			.click();
		await expect(second).toHaveAttribute("aria-pressed", "true");
		await expect(activity.getByText(/^Live, every/)).toBeVisible(FIRST_ROUND);
		// the NAS is this server's: a box's processes have no column for it
		await expect(
			activity.getByRole("columnheader", { name: /NAS/ }),
		).toHaveCount(0);
		await expectNoSidewaysScroll(page);

		await sections.getByRole("link", { name: "Hardware", exact: true }).click();
		await expect(second).toHaveAttribute("aria-pressed", "true");
		await expectNoSidewaysScroll(page);

		// Disk use has no switch of its own any more: the one of the page is it
		await sections.getByRole("link", { name: "Disk use", exact: true }).click();
		await expect(boxes).toHaveCount(1);
		await expect(second).toHaveAttribute("aria-pressed", "true");
		// its ranges stay with the box, which its address then names
		await activity.getByRole("button", { name: "7 days" }).click();
		await expect(page).toHaveURL(new RegExp(`/activity/use/${BOX}\\?range=7$`));
		await expectNoSidewaysScroll(page);

		await boxes.getByRole("button").first().click();
		await sections.getByRole("link", { name: "Overview", exact: true }).click();
		await expect(activity.getByLabel("The host now")).toBeVisible(FIRST_ROUND);
		await expect(activity.getByLabel("box-2 now")).toHaveCount(0);
	});

	test("has a row of its own on Home, which opens its Activity", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/home");
		const computers = page.getByRole("list", { name: "Computers" });
		await expect(computers.getByRole("link")).toHaveCount(2, FIRST_ROUND);
		await expectNoSidewaysScroll(page);
		await computers.getByRole("link", { name: /box-2/ }).click();
		await expect(page).toHaveURL(new RegExp(`/activity\\?box=${BOX}$`));
		const activity = appFrame(page, "activity");
		await expect(activity.getByLabel("box-2 now")).toBeVisible(FIRST_ROUND);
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

	test("says so and since when, with its history and no live numbers", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, `/activity?box=${BOX}`);
		const activity = appFrame(page, "activity");
		await expect(
			activity.getByText("box-2 has been offline since"),
		).toBeVisible(FIRST_ROUND);
		await expect(
			activity
				.getByRole("group", { name: "Box" })
				.getByRole("button", { name: /box-2.*offline/ }),
		).toHaveAttribute("aria-pressed", "true");
		await expect(activity.getByLabel("box-2 now")).toHaveCount(0);
		await expect(activity.getByLabel("The host now")).toHaveCount(0);
		await expect(activity.getByText("box-2 over time")).toBeVisible();
		await expectNoSidewaysScroll(page);

		await gotoApp(page, "/home");
		await expect(
			page
				.getByRole("list", { name: "Computers" })
				.getByRole("link", { name: /box-2.*offline/ }),
		).toBeVisible(FIRST_ROUND);
	});
});
