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

test("a title is never marked as text, so that the next drag moves it", async ({
	page,
	server,
}, testInfo) => {
	test.skip(testInfo.project.name === "phone", "a finger scrolls the list");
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
	const line = page.getByRole("textbox", { name: "Add a to-do" });
	for (const title of ["Water the plants", "Put out the bin"]) {
		await line.fill(title);
		await line.press("Enter");
		await expect(line).toHaveValue("");
	}
	const titles = page.locator(".db-ttitle");
	await expect(titles).toHaveCount(2);

	// A pull that starts beside the titles and ends behind the last one marks none of them.
	const head = await page
		.getByRole("region", { name: /^No date/ })
		.getByRole("heading")
		.boundingBox();
	const last = await titles.last().boundingBox();
	if (!head || !last) throw new Error("nothing to drag over");
	await page.mouse.move(head.x + 2, head.y + head.height / 2);
	await page.mouse.down();
	await page.mouse.move(last.x + last.width / 2, last.y + last.height / 2, {
		steps: 8,
	});
	await page.mouse.up();
	expect(await page.evaluate(() => String(window.getSelection()))).not.toMatch(
		/Water|bin/,
	);

	// What was marked before goes with the start of a drag, and the drag moves the line.
	const order = await titles.allTextContents();
	await page.evaluate(() => {
		const note = document.querySelector("h1, h2, h3");
		if (note) window.getSelection()?.selectAllChildren(note);
	});
	await titles.first().dragTo(titles.last());
	await expect(titles).toHaveText([...order].reverse());
	expect(await page.evaluate(() => String(window.getSelection()))).toBe("");
});
