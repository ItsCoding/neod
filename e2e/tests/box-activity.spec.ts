import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, openFromDock } from "../fixtures/native.ts";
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
		const processes = sections.getByRole("link", {
			name: "Processes",
			exact: true,
		});
		await expect(processes).toHaveAttribute(
			"href",
			`/activity/processes?box=${BOX}`,
		);
		await processes.click();
		await expect(second).toHaveAttribute("aria-pressed", "true");
		await expect(activity.getByText(/^Live, every/)).toBeVisible(FIRST_ROUND);
		// the NAS is this server's: a box's processes have no column for it
		await expect(
			activity.getByRole("columnheader", { name: /NAS/ }),
		).toHaveCount(0);
		await expectNoSidewaysScroll(page);

		// the address says which computer: a reload, or the address copied elsewhere, shows it again
		const onProcesses = new RegExp(`/activity/processes\\?box=${BOX}$`);
		await expect(page).toHaveURL(onProcesses);
		await page.reload();
		await expect(second).toHaveAttribute("aria-pressed", "true", FIRST_ROUND);
		await expect(activity.getByText(/^Live, every/)).toBeVisible(FIRST_ROUND);

		await sections.getByRole("link", { name: "Hardware", exact: true }).click();
		await expect(second).toHaveAttribute("aria-pressed", "true");
		await expect(page).toHaveURL(
			new RegExp(`/activity/hardware\\?box=${BOX}$`),
		);
		await expectNoSidewaysScroll(page);
		// tabs make no steps of history, as before: the browser's Back leaves Activity, and Forward finds the box again
		await page.goBack();
		await expect(page).toHaveURL(/\/home$/);
		await page.goForward();
		await expect(page).toHaveURL(
			new RegExp(`/activity/hardware\\?box=${BOX}$`),
		);
		await expect(second).toHaveAttribute("aria-pressed", "true", FIRST_ROUND);

		// the phone's Back goes up from a stack to its tab, on the same computer
		if (test.info().project.name === "phone") {
			await sections.getByRole("link", { name: /^Containers/ }).click();
			await activity.getByText("uptime-web-1").click();
			await expect(page).toHaveURL(
				new RegExp(`/activity/containers/uptime\\?box=${BOX}$`),
			);
			await page.getByRole("button", { name: "Back to Activity" }).click();
			await expect(page).toHaveURL(
				new RegExp(`/activity/containers\\?box=${BOX}$`),
			);
			await expect(second).toHaveAttribute("aria-pressed", "true");
		}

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
		await expect(page).toHaveURL(/\/activity$/);
	});

	test("Back and Forward show the computer each page was about", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, `/activity?box=${BOX}`);
		const boxes = appFrame(page, "activity").getByRole("group", {
			name: "Box",
		});
		const here = boxes.getByRole("button").first();
		const second = boxes.getByRole("button", { name: "box-2" });
		await expect(second).toHaveAttribute("aria-pressed", "true", FIRST_ROUND);
		await gotoApp(page, "/activity");
		await expect(here).toHaveAttribute("aria-pressed", "true", FIRST_ROUND);

		await page.goBack();
		await expect(second).toHaveAttribute("aria-pressed", "true", FIRST_ROUND);
		await expect(page).toHaveURL(new RegExp(`/activity\\?box=${BOX}$`));
		await page.goForward();
		await expect(here).toHaveAttribute("aria-pressed", "true", FIRST_ROUND);
		await expect(page).toHaveURL(/\/activity$/);
	});

	test("an address of a box that is not there shows this server", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/activity/system?box=box-0000dead");
		const activity = appFrame(page, "activity");
		await expect(page).toHaveURL(/\/activity\/system$/, FIRST_ROUND);
		await expect(
			activity.getByRole("group", { name: "Box" }).getByRole("button").first(),
		).toHaveAttribute("aria-pressed", "true");
		await expect(activity.getByText("Load", { exact: true })).toBeVisible(
			FIRST_ROUND,
		);
	});

	test("a tile about this server opens this server, with Activity still open on the box", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/activity");
		const activity = appFrame(page, "activity");
		const boxes = activity.getByRole("group", { name: "Box" });
		await expect(boxes.getByRole("button")).toHaveCount(2, FIRST_ROUND);
		const here = boxes.getByRole("button").first();
		const second = boxes.getByRole("button", { name: "box-2" });

		// to Home through the dock, so that Activity stays open behind it; twice, as the choice is made anew in between
		for (let time = 0; time < 2; time += 1) {
			await second.click();
			await expect(second).toHaveAttribute("aria-pressed", "true");
			if (test.info().project.name === "phone") {
				// the recent apps take the dock's places: Home is found in the library
				await openFromDock(page, "All apps");
				await page
					.getByRole("region", { name: "neod" })
					.getByRole("button", { name: "Overview" })
					.click();
			} else
				await page
					.getByRole("toolbar", { name: "Dock" })
					.getByRole("button", { name: /^Overview/ })
					.click();
			await appFrame(page, "home")
				.getByRole("link", { name: "Open CPU" })
				.click();
			await expect(page).toHaveURL(/\/activity\/processes$/);
			await expect(here).toHaveAttribute("aria-pressed", "true");
			await expect(second).toHaveAttribute("aria-pressed", "false");
		}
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
