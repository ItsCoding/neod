import type { Locator, Page } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// Notes databases on the mock host: the real server with its database procedures and live updates, and the real web app.
// The cases run in the desktop project, except the one whose title says "on the phone".

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

const grid = (page: Page, name: string) => page.getByRole("grid", { name });
const panel = (page: Page, name: string) =>
	page.getByRole("dialog", { name: `Entry in ${name}` });
const noteText = (page: Page | Locator) =>
	page.getByRole("textbox", { name: "Note text" });

async function signIn(page: Page, server: MockServer) {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
}

/** "New database" behind the arrow beside "New page"; ends with the table. */
async function createDatabase(page: Page, name: string, template: string) {
	await page.getByRole("button", { name: "More kinds of page" }).click();
	await page
		.getByRole("menuitem", { name: "New database" })
		.or(page.getByRole("button", { name: "New database", exact: true }))
		.click();
	const dialog = page.getByRole("dialog", { name: "New database" });
	await dialog.getByLabel("Name").fill(name);
	await dialog
		.getByRole("button", { name: new RegExp(`^${template}`) })
		.click();
	await expect(grid(page, name)).toBeVisible();
}

async function createPage(page: Page, title: string) {
	await page.getByRole("button", { name: "New page" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New page" });
	await dialog.getByLabel("Title").fill(title);
	const from = page.url();
	await dialog.getByRole("button", { name: "Create" }).click();
	// Not the page that was open before: the new one comes a moment later.
	await expect(page).not.toHaveURL(from);
	await expect(noteText(page)).toBeFocused();
}

/** The cell of an entry under a column, found by the words of the column's header. */
async function cell(table: Locator, entry: string, column: string) {
	await expect(
		table.getByRole("columnheader", { name: column, exact: true }),
	).toBeVisible();
	const names = await table.getByRole("columnheader").allInnerTexts();
	const at = names.findIndex((name) => name.trim() === column);
	return table
		.getByRole("row")
		.filter({
			has: table.page().getByRole("button", { name: `Open ${entry}` }),
		})
		.getByRole("gridcell")
		.nth(at);
}

/** A new entry with this name. */
async function addEntry(page: Page, title: string) {
	await page
		.getByRole("button", { name: /^New( entry)?$/ })
		.first()
		.click();
	const field = page.getByRole("textbox", { name: / of New entry$/ });
	await field.fill(title);
	await field.press("Enter");
	await expect(field).toHaveCount(0);
}

/** Opens a cell's editor, types and confirms. */
async function fill(
	page: Page,
	table: Locator,
	entry: string,
	column: string,
	value: string,
) {
	await (await cell(table, entry, column)).click();
	const field = page.getByRole("textbox", { name: `${column} of ${entry}` });
	await field.fill(value);
	await field.press("Enter");
	await expect(await cell(table, entry, column)).toHaveText(value);
}

async function choose(
	page: Page,
	table: Locator,
	entry: string,
	column: string,
	option: string,
) {
	await (await cell(table, entry, column)).click();
	await page.getByRole("option", { name: option }).click();
	await expect(await cell(table, entry, column)).toContainText(option);
}

/** Nothing of this page is still on its way to the server. */
async function saved(page: Page) {
	await expect
		.poll(() =>
			page.evaluate(() => {
				const event = new Event("beforeunload", { cancelable: true });
				window.dispatchEvent(event);
				return !event.defaultPrevented;
			}),
		)
		.toBe(true);
}

async function columnMenu(page: Page, table: Locator, column: string) {
	await table
		.getByRole("columnheader", { name: column, exact: true })
		.getByRole("button")
		.click();
	return page.getByRole("dialog", { name: `Column ${column}` });
}

test.describe("Notes databases", () => {
	test("a database from a template is filled, stays after a reload, and two windows see each other's change", async ({
		page,
		context,
		server,
	}) => {
		await signIn(page, server);
		await createDatabase(page, "Books", "Reading list");
		const table = grid(page, "Books");
		await addEntry(page, "Dune");
		await fill(page, table, "Dune", "Author", "Herbert");
		await fill(page, table, "Dune", "Rating", "5");
		await choose(page, table, "Dune", "Status", "Reading");
		await saved(page);

		await page.reload();
		await expect(await cell(table, "Dune", "Author")).toHaveText("Herbert");
		await expect(await cell(table, "Dune", "Rating")).toHaveText("5");
		await expect(await cell(table, "Dune", "Status")).toContainText("Reading");

		const other = await context.newPage();
		await other.goto(new URL(page.url()).pathname);
		const theirs = grid(other, "Books");
		await expect(await cell(theirs, "Dune", "Author")).toHaveText("Herbert");
		await fill(page, table, "Dune", "Author", "Frank Herbert");
		await expect(await cell(theirs, "Dune", "Author")).toHaveText(
			"Frank Herbert",
		);
		await fill(other, theirs, "Dune", "Rating", "4");
		await expect(await cell(table, "Dune", "Rating")).toHaveText("4");
	});

	test("a change of type shows what is lost and can be undone; a deleted column comes back from the history", async ({
		page,
		server,
	}) => {
		await signIn(page, server);
		await createDatabase(page, "Books", "Reading list");
		const table = grid(page, "Books");
		await addEntry(page, "Dune");
		await fill(page, table, "Dune", "Author", "Herbert");

		const menu = await columnMenu(page, table, "Author");
		await menu.getByRole("button", { name: "Change type" }).click();
		await menu.getByRole("button", { name: "Number" }).click();
		const ask = page.getByRole("dialog", {
			name: "Change “Author” from Text to Number?",
		});
		await expect(ask).toContainText("Herbert → empty");
		await ask.getByRole("button", { name: "Change and empty 1 value" }).click();
		await expect(await cell(table, "Dune", "Author")).toHaveText("");
		await page.getByRole("button", { name: "Undo" }).click();
		await expect(await cell(table, "Dune", "Author")).toHaveText("Herbert");

		await (await columnMenu(page, table, "Author"))
			.getByRole("button", { name: "Delete column" })
			.click();
		await page
			.getByRole("dialog", { name: "Delete the column “Author”?" })
			.getByRole("button", { name: "Delete column" })
			.click();
		const author = table.getByRole("columnheader", {
			name: "Author",
			exact: true,
		});
		await expect(author).toHaveCount(0);
		await saved(page);
		await page.reload();
		await expect(table).toBeVisible();
		await expect(author).toHaveCount(0);

		await page.getByRole("button", { name: "Page actions" }).click();
		await page.getByRole("menuitem", { name: "Version history" }).click();
		const history = page.getByRole("dialog", {
			name: "Columns and views of “Books”",
		});
		// The newest state is the one from before the column was deleted.
		await history
			.getByRole("button", { name: /^Restore the columns and views/ })
			.first()
			.click();
		await page
			.getByRole("dialog", { name: "Restore these columns and views?" })
			.getByRole("button", { name: "Restore" })
			.click();
		await expect(await cell(table, "Dune", "Author")).toHaveText("Herbert");
	});

	test("looking at an entry makes no page; what is typed for one is there after a reload", async ({
		page,
		server,
	}) => {
		await signIn(page, server);
		await createDatabase(page, "Books", "Empty table");
		const table = grid(page, "Books");
		await addEntry(page, "Dune");
		await saved(page);
		const pages = async () => {
			const response = await page.request.get("/trpc/notes.tree");
			const body = (await response.json()) as {
				result: { data: { entryOf?: string }[] };
			};
			return body.result.data.filter((node) => node.entryOf).length;
		};
		const open = () =>
			table.getByRole("button", { name: "Open Dune" }).click({ force: true });
		const entry = panel(page, "Books");
		const hint = entry.getByRole("textbox", { name: "Page text" });

		await open();
		await expect(hint).toBeVisible();
		await hint.click();
		await entry.getByRole("button", { name: "Close" }).click();
		await expect(entry).toBeHidden();
		expect(await pages()).toBe(0);

		await open();
		await hint.click();
		await page.keyboard.type("A desert planet");
		await expect(noteText(entry)).toContainText("A desert planet");
		expect(await pages()).toBe(1);

		await page.reload();
		await open();
		await expect(noteText(entry)).toContainText("A desert planet");
	});

	test("a database block in a note edits the same data, and removing the block leaves the database", async ({
		page,
		server,
	}) => {
		await signIn(page, server);
		await createDatabase(page, "Books", "Reading list");
		await addEntry(page, "Dune");
		await saved(page);
		await createPage(page, "Weekend");
		await page.keyboard.type("/show a database");
		await page.getByRole("option", { name: "Show a database" }).click();
		await page
			.getByRole("dialog", { name: "Show a database" })
			.getByRole("button", { name: "Books" })
			.click();
		const block = noteText(page).getByRole("grid", { name: "Books" });
		await fill(page, block, "Dune", "Author", "Herbert");
		await saved(page);

		await page.getByRole("button", { name: "Block menu of Books" }).click();
		await page.getByRole("menuitem", { name: "Remove this block" }).click();
		await expect(block).toHaveCount(0);

		await page
			.getByRole("tree", { name: "Notes" })
			.getByRole("treeitem", { name: /Books/ })
			.click();
		await expect(await cell(grid(page, "Books"), "Dune", "Author")).toHaveText(
			"Herbert",
		);
	});

	test("text typed offline on a normal page is there after a reload and reaches the server", async ({
		page,
		context,
		server,
	}) => {
		// The page's live connection can be cut, and stays cut over a reload until it is let through again.
		let cut = false;
		const open: { close(): Promise<void> }[] = [];
		await page.routeWebSocket(/\/ws\/notes/, (socket) => {
			if (cut) return void socket.close();
			socket.connectToServer();
			open.push(socket);
		});
		await signIn(page, server);
		await createPage(page, "Shopping");
		await page.keyboard.type("Milk");
		const status = page.getByRole("status", { name: "Status" });
		await expect(status).toContainText("Synced");

		cut = true;
		await Promise.all(open.splice(0).map((socket) => socket.close()));
		await expect(status).not.toContainText("Synced");
		await noteText(page).click();
		await page.keyboard.press("End");
		await page.keyboard.type(" and bread");
		await expect(noteText(page)).toContainText("Milk and bread");
		// The copy in the browser is written a moment after the key press.
		await expect
			.poll(() =>
				page.evaluate(() =>
					Object.keys(localStorage).some((k) =>
						k.startsWith("neo.notes.unsent."),
					),
				),
			)
			.toBe(true);

		await page.reload();
		// Still cut off: the page cannot be read yet, and says that what was typed is kept.
		await expect(status).toContainText("Offline");
		cut = false;
		await expect(noteText(page)).toContainText("Milk and bread");
		await expect(status).toContainText("Synced");

		const other = await context.newPage();
		await other.goto(new URL(page.url()).pathname);
		await expect(noteText(other)).toContainText("Milk and bread");
	});

	test("a machine in a cell shows its status, and where Notes is view only nothing can be changed", async ({
		page,
		server,
	}) => {
		await signIn(page, server);
		await createDatabase(page, "Jobs", "Empty table");
		const table = grid(page, "Jobs");
		await addEntry(page, "Updates");
		await page.getByRole("button", { name: "Add a column" }).click();
		await page
			.getByRole("menuitem", { name: "neod thing", exact: true })
			.click();
		await page
			.getByRole("textbox", { name: "Name of the column" })
			.press("Enter");
		await (await cell(table, "Updates", "neod thing")).click();
		const machine = page
			.getByRole("group", { name: "Machines" })
			.getByRole("option")
			.first();
		await expect(machine).toBeVisible();
		await machine.click();
		const chosen = await cell(table, "Updates", "neod thing");
		await expect(chosen).toContainText(/Running|Stopped|Paused|Suspended/);
		await saved(page);

		await gotoApp(page, "/settings/access");
		await page.getByLabel("Notes on LAN").selectOption("view");
		await page.getByRole("button", { name: "Save" }).click();
		const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
		await confirm.getByLabel("Password").fill(PASSWORD);
		await confirm.getByRole("button", { name: "Confirm" }).click();
		await expect(page.getByText("Access by network saved")).toBeVisible();

		await gotoApp(page, "/notes");
		await page
			.getByRole("tree", { name: "Notes" })
			.getByRole("treeitem", { name: /Jobs/ })
			.click();
		await expect(table).toHaveAttribute("aria-readonly", "true");
		await expect(chosen).toContainText(/Running|Stopped|Paused|Suspended/);
		const notes = appFrame(page, "notes");
		await expect(
			notes.getByRole("button", { name: "New entry", exact: true }),
		).toBeDisabled();
		await expect(
			notes.getByRole("button", { name: "Add a column" }),
		).toHaveCount(0);
		await (await cell(table, "Updates", "Name")).click();
		await expect(
			page.getByRole("textbox", { name: "Name of Updates" }),
		).toHaveCount(0);
		// A thing still has its card, with nothing to pick in it.
		await chosen.click();
		await expect(
			page.getByRole("button", { name: "Open", exact: true }),
		).toBeVisible();
		await expect(
			page.getByRole("listbox", { name: "neod thing of Updates" }),
		).toHaveCount(0);
	});

	test("an entry is added and filled in its panel on the phone, and stays after a reload", async ({
		page,
		server,
	}) => {
		await signIn(page, server);
		await createDatabase(page, "Books", "Reading list");
		const table = grid(page, "Books");
		await addEntry(page, "Dune");
		await (await cell(table, "Dune", "Title")).click();
		const entry = panel(page, "Books");
		await entry.getByRole("button", { name: /^Author/ }).click();
		const field = page.getByRole("textbox", { name: "Author of Dune" });
		await field.fill("Herbert");
		await field.press("Enter");
		await expect(entry.getByRole("button", { name: /^Author/ })).toContainText(
			"Herbert",
		);
		await saved(page);

		await page.reload();
		await expect(await cell(table, "Dune", "Author")).toHaveText("Herbert");
	});

	test("to-do boxes in an entry's page and the name of a kept version keep their shape on the phone", async ({
		page,
		server,
	}) => {
		await signIn(page, server);
		await createDatabase(page, "Books", "Empty table");
		const table = grid(page, "Books");
		await addEntry(page, "Dune");
		await (await cell(table, "Dune", "Name")).click();
		const entry = panel(page, "Books");
		await entry.getByRole("textbox", { name: "Page text" }).click();
		await page.keyboard.type("Plan");
		await expect(noteText(entry)).toContainText("Plan");
		await noteText(entry).click();
		await page.keyboard.press("End");
		await page.keyboard.press("Enter");
		await page.keyboard.type("[] Ladder");
		const box = await entry.getByRole("checkbox").boundingBox();
		expect(box?.height).toBeLessThan(24);
		await entry.getByRole("button", { name: "Close" }).click();

		await page.getByRole("button", { name: "Page actions" }).click();
		// On the phone the page's actions are a sheet of buttons.
		await page.getByRole("button", { name: "Version history" }).click();
		const history = page.getByRole("dialog", {
			name: "Columns and views of “Books”",
		});
		await history
			.getByRole("button", { name: "Keep this version now" })
			.click();
		const ask = page.getByRole("textbox", { name: /name/i });
		await ask.fill("Before the winter tidy-up");
		await ask.press("Enter");
		const name = history.getByText("Before the winter tidy-up");
		await expect(name).toBeVisible();
		expect((await name.boundingBox())?.width).toBeGreaterThan(160);
	});
});
