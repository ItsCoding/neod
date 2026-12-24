import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// A to-do list on the mock host, on the desktop and on the phone.

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test("a new to-do list takes lines, ticks one off with Undo, and keeps them", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await page.getByRole("button", { name: "More kinds of page" }).click();
	await page
		.getByRole("menuitem", { name: "New database" })
		.or(page.getByRole("button", { name: "New database", exact: true }))
		.click();
	const dialog = page.getByRole("dialog", { name: "New database" });
	await dialog.getByLabel("Name").fill("Chores");
	await dialog.getByRole("button", { name: /^To-do list/ }).click();
	await expect(page.getByText("Nothing to do")).toBeVisible();

	const line = page.getByRole("textbox", { name: "Add a to-do" });
	await line.fill("Water the plants");
	await line.press("Enter");
	await expect(line).toHaveValue("");
	await expect(line).toBeFocused();
	await page.getByRole("button", { name: "Due date of the new one" }).click();
	// The day that is marked as today.
	await page.locator('.db-day[aria-current="date"]').click();
	await expect(line).toBeFocused();
	await line.fill("Put out the bin");
	await line.press("Enter");

	const today = page.getByRole("region", { name: /^Today/ });
	const none = page.getByRole("region", { name: /^No date/ });
	await expect(today.getByRole("checkbox")).toHaveCount(1);
	await expect(none.getByRole("checkbox")).toHaveCount(1);

	await page.getByRole("checkbox", { name: "Done: Put out the bin" }).click();
	const done = page.getByRole("button", { name: /^Done 1/ });
	await expect(today).toHaveCount(0);
	await expect(done).toBeVisible();
	await page.getByRole("button", { name: "Undo" }).click();
	await expect(today.getByRole("checkbox")).not.toBeChecked();
	await expect(done).toHaveCount(0);

	await page.getByRole("checkbox", { name: "Done: Water the plants" }).click();
	await expect(done).toBeVisible();
	await page.reload();
	await expect(today.getByRole("checkbox")).toHaveCount(1);
	await done.click();
	await expect(
		page.getByRole("checkbox", { name: "Done: Water the plants" }),
	).toBeChecked();
});
