import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// The hardware check, the box chip and filter in the machines list, and the Where step of a new machine, on the mock host. With
// `NEO_MOCK_BOX=1` the host holds a second box ("box-2"); `NEO_MOCK_HWCHECK_MS` makes a check on this box short. The mock box
// cannot hold a check (its mock helper is made per call), so a check on it ends as "did not finish": that is the refusal path.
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
		}
		await filter.getByRole("button", { name: /box-2/ }).click();
		await expect(filter.getByRole("button", { name: /box-2/ })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		// the list is filtered, not only the chip pressed: on the mock host every machine is on box-2, so this box has none
		await expect(
			machines.getByRole("link", { name: "haos" }).first(),
		).toBeVisible();
		await filter
			.getByRole("button", { name: /^(?!All boxes)(?!.*box-2)/ })
			.first()
			.click();
		await expect(machines.getByText("No machines match")).toBeVisible();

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
