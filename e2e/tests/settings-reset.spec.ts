import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// The date format, Reset settings and Run setup again, against the mock host. Both projects.

// with the desktop on, as every installation has it: the server keeps the date format
test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

test("a date format is chosen, shows in the preview, and a reset puts it back after the password", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/datetime");
	const settings = appFrame(page, "settings");
	const format = settings.getByRole("region", { name: "Date format" });
	// the save goes a moment after the click, and the next address loads the page anew
	const saved = page.waitForResponse((answer) =>
		answer.url().includes("desktop.prefs.set"),
	);
	await format
		.getByRole("group", { name: "Date" })
		.getByRole("button", { name: "2026-12-14" })
		.click();
	await expect(format.locator(".dt-preview b")).toHaveText(
		/^\d{4}-\d{2}-\d{2}/,
	);
	expect((await saved).ok()).toBe(true);

	await gotoApp(page, "/settings/advanced");
	const reset = settings.getByRole("region", { name: "Reset settings" });
	await expect(
		reset.getByRole("checkbox", { name: /^Date format/ }),
	).toBeChecked();
	await expect(
		reset.getByRole("checkbox", { name: /^Access by network/ }),
	).not.toBeChecked();
	await expect(reset.getByText("Date: 2026-12-14 → Automatic")).toBeVisible();
	await reset.getByRole("button", { name: "Reset settings" }).click();
	await confirmWithPassword(page);
	await expect(reset.getByText("Settings reset")).toBeVisible();
	await expect(
		reset.getByRole("checkbox", { name: /^Date format/ }),
	).toBeDisabled();

	await gotoApp(page, "/settings/datetime");
	await expect(
		format
			.getByRole("group", { name: "Date" })
			.getByRole("button", { name: "Automatic" }),
	).toHaveAttribute("aria-pressed", "true");
});

test("Run setup again brings the hidden setup list back", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/setup");
	const settings = appFrame(page, "settings");
	const list = settings.getByRole("region", { name: "Finish setting up" });
	await list.getByRole("button", { name: "Hide" }).click();
	await page
		.getByRole("dialog", { name: "Hide Finish setting up?" })
		.getByRole("button", { name: "Hide" })
		.click();
	await expect(list).toHaveCount(0);

	await gotoApp(page, "/settings/advanced");
	await settings.getByRole("button", { name: "Run setup again" }).click();
	await expect(list).toBeVisible();
	await expect(page).toHaveURL(/\/settings\/setup$/);
});
