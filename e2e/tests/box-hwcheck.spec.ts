import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// The hardware check, the box chip and filter in the machines list, and the Where step of a new machine, on the mock host. With
// `NEO_MOCK_BOX=1` the host holds a second box ("box-2", with machines of its own); `NEO_MOCK_HWCHECK_MS` makes a check short, on either
// box. `NEO_MOCK_HWCHECK=no-start` is a check that takes the order and never comes up: it ends as "did not finish".
// Both projects (desktop and phone) run every test.
const FEATURES = "home,machines,terminal,settings,desktop";
const SECOND = "box-00000b02";

/** Chooses the box's parts as they are, confirms, and types the password. */
async function startCheck(page: Page, settings: Locator) {
	await settings.getByRole("button", { name: "Start check…" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await dialog.getByRole("button", { name: "Start check" }).click();
	await confirmWithPassword(page);
}

test.describe("Check hardware with a second box", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_BOX: "1",
			NEO_MOCK_HWCHECK_MS: "4000",
		},
	});

	test("checks this box, shows the result, and compares two results", async ({
		page,
		server,
	}) => {
		test.setTimeout(180_000);
		await firstRunSetup(page, server);
		const settings = appFrame(page, "settings");

		await gotoApp(page, "/settings/boxes");
		await expect(
			settings.getByRole("link", { name: "Check hardware of box-2" }),
		).toBeVisible();

		await gotoApp(page, "/settings/boxes/check/local");
		await expect(
			settings.getByRole("heading", { name: "What to check" }),
		).toBeVisible();
		await settings.getByRole("button", { name: "Start check…" }).click();
		const dialog = page.getByRole("dialog");
		// the confirmation says what is installed and written, and how long it takes
		await expect(dialog).toContainText(/minutes/);
		await dialog.getByRole("button", { name: "Start check" }).click();
		await confirmWithPassword(page);
		await expect(
			settings.getByRole("button", { name: "Cancel" }),
		).toBeVisible();
		await expect(settings.getByRole("region", { name: "Result" })).toBeVisible({
			timeout: 60_000,
		});

		// a second result of this box, then the comparison
		await gotoApp(page, "/settings/boxes/check/local");
		await startCheck(page, settings);
		await expect(settings.getByRole("region", { name: "Result" })).toBeVisible({
			timeout: 60_000,
		});
		await settings.getByRole("link", { name: "Compare…" }).click();
		await expect(settings.getByRole("table")).toBeVisible();
	});

	test("the machines list names the box of each machine and filters by box; a new machine asks where", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		const machines = appFrame(page, "machines");
		await gotoApp(page, "/machines");
		const filter = machines.getByRole("group", { name: "Filter by box" });
		await expect(filter).toBeVisible();
		await expect(
			filter.getByRole("button", { name: /All boxes/ }),
		).toHaveAttribute("aria-pressed", "true");
		// the table names the box of each machine at the default window width (it is a column of its own, not hidden by its place)
		if (test.info().project.name === "desktop") {
			const head = machines.getByRole("columnheader", { name: "Box" });
			await expect(head).toBeVisible();
			await expect(head).toHaveAttribute("data-col", "box");
			// with the Box column the table still fits its room at every window width, sidebar open or closed: no sideways scroll
			const controls = page.getByRole("toolbar", {
				name: "Machines window controls",
			});
			await controls.getByRole("button", { name: "Maximize" }).click();
			const win = page.locator('section.wm-win[data-app="machines"]');
			const scroll = machines.locator(".mch-tbl .tbl-scroll");
			const overflow = () =>
				scroll.evaluate((el) => el.scrollWidth - el.clientWidth);
			for (const sidebar of ["open", "closed"]) {
				if (sidebar === "closed")
					await controls.getByRole("button", { name: "Hide sidebar" }).click();
				for (const width of [978, 1172, 1250, 1332, 1440, 1700]) {
					await page.setViewportSize({ width, height: 900 });
					// the maximized window has followed the new size
					await expect
						.poll(() =>
							win.evaluate((el) =>
								Math.round(el.getBoundingClientRect().width),
							),
						)
						.toBe(width);
					await expect
						.poll(overflow, { message: `${width} px, sidebar ${sidebar}` })
						.toBeLessThanOrEqual(0);
				}
			}
			await controls.getByRole("button", { name: "Show sidebar" }).click();
			await page.setViewportSize({ width: 1440, height: 900 });
		}
		await filter.getByRole("button", { name: /box-2/ }).click();
		await expect(filter.getByRole("button", { name: /box-2/ })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		// the list is filtered, not only the chip pressed: each box shows its own machines and none of the other's
		// (the table, or the cards of the phone: the sidebar goes on listing every machine)
		const list = machines.locator(".mch-tbl, .mch-mcard");
		const onThisBox = list.filter({ hasText: "haos" });
		const onBoxTwo = list.filter({ hasText: "media-server" });
		await expect(onBoxTwo.first()).toBeVisible();
		await expect(onThisBox).toHaveCount(0);
		await filter
			.getByRole("button", { name: /^(?!All boxes)(?!.*box-2)/ })
			.first()
			.click();
		await expect(onThisBox.first()).toBeVisible();
		await expect(onBoxTwo).toHaveCount(0);

		await gotoApp(page, "/machines/new");
		for (let step = 0; step < 4; step += 1) {
			await machines.getByRole("button", { name: "Next" }).click();
		}
		const where = machines.getByRole("radiogroup", { name: "Box" });
		await expect(where).toBeVisible();
		await expect(where.getByRole("radio")).toHaveCount(2);
		await expect(where.getByText(/Fits\.|Too small\./).first()).toBeVisible();
	});
});

test.describe("Check hardware on a box where it cannot start", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_BOX: "1",
			NEO_MOCK_HWCHECK: "no-start",
		},
	});

	test("a check on the other box that cannot start ends as 'did not finish'", async ({
		page,
		server,
	}) => {
		test.setTimeout(180_000);
		await firstRunSetup(page, server);
		const settings = appFrame(page, "settings");
		await gotoApp(page, `/settings/boxes/check/${SECOND}`);
		await expect(
			settings.getByRole("heading", { name: "What to check" }),
		).toBeVisible();
		await startCheck(page, settings);
		await expect(settings.getByRole("region", { name: "Result" })).toBeVisible({
			timeout: 90_000,
		});
		await expect(settings.getByText(/did not finish/i).first()).toBeVisible();
		await expect(
			settings.getByText(/The check did not start on box-2/).first(),
		).toBeVisible();
	});
});

test.describe("Check hardware with one box", () => {
	test.use({
		serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_HWCHECK_MS: "4000" },
	});

	test("is on this box's card, nothing about boxes shows in the machines list, and the check runs", async ({
		page,
		server,
	}) => {
		test.setTimeout(120_000);
		await firstRunSetup(page, server);
		const settings = appFrame(page, "settings");
		await gotoApp(page, "/settings/boxes");
		await expect(settings.getByText(/Never checked/)).toBeVisible();
		await settings
			.getByRole("link", { name: /Check hardware of/ })
			.first()
			.click();
		await expect(
			settings.getByRole("heading", { name: "What to check" }),
		).toBeVisible();
		await startCheck(page, settings);
		await expect(settings.getByRole("region", { name: "Result" })).toBeVisible({
			timeout: 60_000,
		});

		await gotoApp(page, "/machines");
		const machines = appFrame(page, "machines");
		await expect(
			machines.getByRole("searchbox", { name: "Search machines" }),
		).toBeVisible();
		await expect(
			machines.getByRole("group", { name: "Filter by box" }),
		).toHaveCount(0);
	});
});
