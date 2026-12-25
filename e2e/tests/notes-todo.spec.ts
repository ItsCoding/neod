import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// A to-do list on the mock host, on the desktop and on the phone.

// The server in one zone and the browser in another: days and times are the server's.
test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,desktop,notes",
		TZ: "Europe/Berlin",
	},
	timezoneId: "America/New_York",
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

test("a time is typed and shown as the server's clock has it", async ({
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
	await dialog.getByLabel("Name").fill("Calls");
	await dialog.getByRole("button", { name: /^To-do list/ }).click();
	const line = page.getByRole("textbox", { name: "Add a to-do" });
	await line.fill("Ring the plumber");
	await line.press("Enter");
	await page
		.getByRole("button", { name: "Add a due date to Ring the plumber" })
		.click();
	await page.getByText("With a time").click();
	// The line has moved to another group: its editor went with it and is whole.
	await expect(page.getByText("Clear the date")).toBeInViewport();
	await expect(
		page.getByText(/^Times are those of .*\(Europe\/Berlin\)\.$/),
	).toBeVisible();
	const time = page.getByLabel("Start time");
	await time.fill("00:30");
	await time.press("Enter");
	await expect(time).toHaveValue("00:30");
	await page.keyboard.press("Escape");
	const due = page.getByRole("button", {
		name: /Change the date of Ring the plumber/,
	});
	await expect(due).toContainText(/12:30|00:30/);
	await page.reload();
	await expect(due).toContainText(/12:30|00:30/);
	await due.click();
	await expect(time).toHaveValue("00:30");
});
