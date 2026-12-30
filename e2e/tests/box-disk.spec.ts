import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Disk app with a second box on the mock host (`NEO_MOCK_BOX=1`: "box-2", whose agent runs in the same process and whose
// file systems and folders are not those of the first). Both projects (desktop and phone) run every test.
const FEATURES =
	"home,machines,docker,terminal,settings,settings.storage,desktop,activity";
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

test.describe("a second box", () => {
	test.use({ serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_BOX: "1" } });

	test("is chosen with the keyboard, scanned, and looked into; this server stays as it was", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk");
		const disk = appFrame(page, "disk");
		const boxes = disk.getByRole("group", { name: "Box" });
		await expect(boxes.getByRole("button")).toHaveCount(2, FIRST_ROUND);
		const here = boxes.getByRole("button").first();
		const second = boxes.getByRole("button", { name: "box-2" });
		await expect(here).toHaveAttribute("aria-pressed", "true");
		await expect(disk.getByText("/srv/archive")).toHaveCount(0);

		await second.focus();
		await page.keyboard.press("Enter");
		await expect(second).toHaveAttribute("aria-pressed", "true");
		await expect(second).toBeFocused();
		await expect(page).toHaveURL(new RegExp(`/disk\\?box=${BOX}$`));
		await expect(disk.getByText("/srv/archive").first()).toBeVisible(
			FIRST_ROUND,
		);
		await expect(disk.getByText("Not scanned yet").first()).toBeVisible();
		await expectNoSidewaysScroll(page);

		await disk.getByRole("button", { name: "Scan now" }).click();
		await expect(disk.getByText(/^Scanned /).first()).toBeVisible({
			timeout: 30_000,
		});
		await expectNoSidewaysScroll(page);

		// its folders, not the ones of this server with the same root
		await disk
			.getByRole("link", { name: "See what uses the space" })
			.first()
			.click();
		await expect(second).toHaveAttribute("aria-pressed", "true");
		await expect(disk.getByRole("img", { name: /^Treemap of / })).toBeVisible();
		const list = disk.getByRole("tree", { name: /^Biggest items in / });
		await list.getByRole("link", { name: "opt", exact: true }).click();
		const opt = disk.getByRole("tree", { name: "Biggest items in /opt" });
		await expect(opt.getByText("box-only")).toBeVisible();
		// Files is about this server: a folder of the box has no way there
		await expect(disk.getByText("Open in Files")).toHaveCount(0);
		await expectNoSidewaysScroll(page);

		// the address says which computer: a reload comes back to the folder of the box
		await page.reload();
		await expect(second).toHaveAttribute("aria-pressed", "true", FIRST_ROUND);
		await expect(opt.getByText("box-only")).toBeVisible(FIRST_ROUND);

		// nothing was scanned on this server by all that
		await here.click();
		await expect(here).toHaveAttribute("aria-pressed", "true");
		await gotoApp(page, "/disk");
		await expect(disk.getByText("Not scanned yet").first()).toBeVisible();
		await expect(disk.getByText("/srv/archive")).toHaveCount(0);
	});
});

test.describe("a scan of the box that takes a while (the mock walks for 6 seconds)", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_BOX: "1",
			NEO_MOCK_DISK_SCAN_MS: "6000",
		},
	});

	test("shows its progress on the page of the box, and one line on the page of this server", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, `/disk?box=${BOX}`);
		const disk = appFrame(page, "disk");
		const boxes = disk.getByRole("group", { name: "Box" });
		await expect(disk.getByText("/srv/archive").first()).toBeVisible(
			FIRST_ROUND,
		);
		await disk.getByRole("button", { name: "Scan now" }).click();
		const bar = disk.getByRole("progressbar", { name: "Scan progress" });
		await expect(bar).toBeVisible();
		await expectNoSidewaysScroll(page);

		await boxes.getByRole("button").first().click();
		await expect(disk.getByText(/box-2 is being scanned/)).toBeVisible();
		await expect(bar).toHaveCount(0);
		await expectNoSidewaysScroll(page);

		await boxes.getByRole("button", { name: "box-2" }).click();
		await expect(bar).toBeVisible();
		await expect(disk.getByText(/^Scanned /).first()).toBeVisible({
			timeout: 40_000,
		});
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

	test("says so, and cannot be scanned", async ({ page, server }) => {
		await firstRunSetup(page, server);
		await gotoApp(page, `/disk?box=${BOX}`);
		const disk = appFrame(page, "disk");
		await expect(disk.getByText("box-2 has been offline since")).toBeVisible(
			FIRST_ROUND,
		);
		await expect(disk.getByRole("button", { name: "Scan now" })).toBeDisabled();
		await expect(disk.getByText("No disks known yet")).toBeVisible();
		await expectNoSidewaysScroll(page);
	});
});
