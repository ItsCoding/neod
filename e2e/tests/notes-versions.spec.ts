import type { Browser, Page } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Page versions on the mock host: the history, a restore while a second browser context types in the page, and elements of
// a later neod. neod keeps a version by itself every ten minutes of editing; these tests use what comes about at once
// instead: the copy before a large deletion or a restore, and a version kept by name through the server's own procedure.
// The cases run in the desktop project, except the one whose title says "on the phone".

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

const editor = (page: Page) => page.getByRole("textbox", { name: "Note text" });
const block = (page: Page, text: string) =>
	editor(page).locator("[data-slate-node=element]", { hasText: text }).first();
const history = (page: Page) => page.getByRole("region", { name: "History" });
const bar = (page: Page) => page.getByRole("group", { name: "This version" });
const then = (page: Page) =>
	page.getByRole("region", { name: "The page then" });

/** Signs in, makes a page and leaves it open and empty. `csrf` calls a tRPC mutation as the app itself would. */
async function start(page: Page, server: MockServer, title: string) {
	let token = "";
	page.on("request", (request) => {
		token = request.headers()["x-neo-csrf"] ?? token;
	});
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await page.getByRole("button", { name: "New page" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New page" });
	await dialog.getByLabel("Title").fill(title);
	const from = page.url();
	await dialog.getByRole("button", { name: "Create" }).click();
	// Not the page that was open before: the new one comes a moment later.
	await expect(page).not.toHaveURL(from);
	await expect(editor(page)).toBeVisible();
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}$/);
	const id = new URL(page.url()).pathname.split("/").pop() ?? "";
	const call = async (procedure: string, input: object) => {
		const response = await page.request.post(`/trpc/${procedure}`, {
			data: input,
			headers: { "x-neo-csrf": token, origin: server.baseURL },
		});
		expect(response.ok(), await response.text()).toBe(true);
	};
	const keepNow = (name: string) =>
		call("notes.versions.keepNow", { noteId: id, name });
	return { id, keepNow };
}

/** The server has what the editor holds. */
async function synced(page: Page) {
	await expect(page.getByRole("status", { name: "Status" })).toContainText(
		"Synced",
	);
}

async function write(page: Page, ...lines: string[]) {
	await editor(page).click();
	for (const [index, line] of lines.entries()) {
		if (index > 0) await page.keyboard.press("Enter");
		await page.keyboard.type(line);
	}
	await synced(page);
}

/** Puts the caret at the start of the block with this text. */
async function caretAtStart(page: Page, text: string) {
	await block(page, text).click();
	await page.keyboard.press("Home");
}

async function openHistory(page: Page) {
	await page.getByRole("button", { name: "Page actions" }).click();
	// A menu on the desktop, a sheet of buttons on the phone.
	await page
		.getByRole("menuitem", { name: "Version history" })
		.or(page.getByRole("button", { name: "Version history", exact: true }))
		.click();
	await expect(history(page)).toBeVisible();
}

/** Restores the named version; `meanwhile` starts when only the answer to the question is left. */
async function restore(
	page: Page,
	name: string,
	meanwhile?: () => Promise<void>,
) {
	await history(page).getByRole("button", { name }).click();
	await expect(bar(page)).toContainText(name);
	await bar(page).getByRole("button", { name: "Restore" }).click();
	const confirm = page
		.getByRole("dialog", { name: "Restore this version?" })
		.getByRole("button", { name: "Restore" });
	await expect(confirm).toBeVisible();
	const other = meanwhile?.();
	await confirm.click();
	await other;
}

/** A second browser with the same session: another device in the page. */
async function secondDevice(browser: Browser, page: Page, server: MockServer) {
	const context = await browser.newContext({
		baseURL: server.baseURL,
		storageState: await page.context().storageState(),
		viewport: { width: 1440, height: 900 },
	});
	const other = await context.newPage();
	await other.goto(new URL(page.url()).pathname);
	return { other, context };
}

test.describe("Notes page versions", () => {
	test("a restore keeps what a second browser is typing, in another block and in the same paragraph, and can be undone", async ({
		page,
		browser,
		server,
	}) => {
		const { keepNow } = await start(page, server, "Garden");
		await write(page, "Alpha", "Beta");
		await keepNow("before the change");
		await caretAtStart(page, "Alpha");
		await page.keyboard.press("End");
		await page.keyboard.type(" changed");
		await synced(page);

		const { other, context } = await secondDevice(browser, page, server);
		await expect(editor(other)).toContainText("Alpha changed");
		await caretAtStart(other, "Beta");
		await openHistory(page);

		// The other device types on while the restore happens. What the server has by then goes with the page into the
		// copy made before the restore; what comes after stays.
		await restore(page, "before the change", () =>
			other.keyboard.type("typed before, during and after it ", { delay: 60 }),
		);
		for (const view of [page, other]) {
			await expect(editor(view)).toContainText("after it Beta");
			await expect(editor(view)).not.toContainText("changed");
			await expect(editor(view)).toContainText("Alpha");
		}
		// A restore is nobody else in the page.
		await expect(
			page.getByRole("list", { name: "Also in this page" }),
		).not.toContainText("Restore");

		// The message's Undo; the toolbar of the editor has one of its own, which is an icon.
		await page.getByText("Undo", { exact: true }).click();
		await expect(page.getByText("Restore undone")).toBeVisible();
		await expect(editor(other)).toContainText("Alpha changed");

		// The same again, typing in the very paragraph the restore changes.
		await caretAtStart(other, "Alpha changed");
		await openHistory(page);
		await restore(page, "before the change", () =>
			other.keyboard.type("typed into the same paragraph ", { delay: 60 }),
		);
		for (const view of [page, other]) {
			await expect(editor(view)).toContainText("paragraph Alpha");
			await expect(editor(view)).not.toContainText("changed");
		}
		await context.close();
	});

	test("keep a version by name, copy a part of it and paste it, and the delete question counts it", async ({
		page,
		server,
	}) => {
		await start(page, server, "Recipes");
		const long = "flour and water and salt ".repeat(12);
		await write(page, `Sourdough ${long}`);
		// Taking all of it away keeps the page as it was.
		await page.keyboard.press("Control+a");
		await page.keyboard.press("Delete");
		await page.keyboard.type("Empty now");
		await synced(page);

		await openHistory(page);
		await expect(bar(page)).toContainText("Before a large deletion");
		await bar(page).getByRole("button", { name: "Keep this version" }).click();
		const dialog = page.getByRole("dialog", { name: "Keep this version" });
		await dialog.getByLabel("Name").fill("the good one");
		await dialog.getByRole("button", { name: "Keep" }).click();
		await expect(
			history(page).getByRole("button", { name: "the good one" }),
		).toBeVisible();
		await expect(history(page)).toContainText("Kept by you");

		await then(page)
			.getByText("Sourdough")
			.dblclick({
				position: { x: 20, y: 8 },
			});
		await page.getByRole("button", { name: "Copy this part" }).click();
		await expect(page.getByText("Copied")).toBeVisible();
		await history(page).getByRole("button", { name: "Close history" }).click();
		await caretAtStart(page, "Empty now");
		await page.keyboard.press("Control+v");
		await expect(editor(page)).toContainText(/Sourdough\s*Empty now/);

		await page.getByRole("button", { name: "Page actions" }).click();
		await page.getByRole("menuitem", { name: /trash/i }).click();
		await page.getByRole("button", { name: /^Trash/ }).click();
		await page.getByRole("button", { name: "Delete Recipes forever" }).click();
		await expect(
			page.getByRole("dialog", { name: "Delete forever?" }),
		).toContainText("1 kept version (1 of them named)");
	});

	test("after pasting lines and editing one, only that one is shown as changed", async ({
		page,
		server,
	}) => {
		const { keepNow } = await start(page, server, "Pasted");
		await write(page, "x");
		// Lines from another program, pasted as text.
		await page.evaluate(() => {
			document.addEventListener(
				"copy",
				(event) => {
					event.preventDefault();
					event.stopImmediatePropagation();
					event.clipboardData?.setData(
						"text/plain",
						"first line\nsecond line\nthird line",
					);
				},
				{ capture: true, once: true },
			);
		});
		await page.keyboard.press("Control+a");
		await page.keyboard.press("Control+c");
		await page.keyboard.press("Control+v");
		await expect(editor(page)).toContainText("third line");
		await synced(page);
		await keepNow("pasted");
		await caretAtStart(page, "second line");
		await page.keyboard.type("edited ");
		await synced(page);

		await openHistory(page);
		await history(page).getByRole("button", { name: "pasted" }).click();
		await bar(page).getByRole("button", { name: "Changes" }).click();
		const changes = page.getByRole("region", { name: "Changes" });
		await expect(changes).toContainText("edited second line");
		// The words that came are marked, and no block is marked as changed.
		await expect(changes.locator("ins")).toHaveCount(1);
		await expect(changes.locator("ins")).toContainText("edited");
		await expect(changes.locator(".nt-diff.is-changed")).toHaveCount(0);
	});

	test("elements of a later neod stay through cut, paste, a drag and a reload", async ({
		page,
		server,
	}) => {
		await start(page, server, "From later");
		await write(page, "x");
		// What a later neod would have put into the page, on the clipboard as the editor's own content.
		await page.evaluate(() => {
			const p = (text: string) => ({ type: "p", children: [{ text }] });
			const nodes = [
				p("first line"),
				{
					type: "later_box",
					neoVoid: true,
					ref: "keep-me",
					children: [{ text: "" }],
				},
				p("last line"),
			];
			document.addEventListener(
				"copy",
				(event) => {
					event.preventDefault();
					event.stopImmediatePropagation();
					event.clipboardData?.setData(
						"application/x-slate-fragment",
						btoa(encodeURIComponent(JSON.stringify(nodes))),
					);
					event.clipboardData?.setData("text/plain", "first line");
				},
				{ capture: true, once: true },
			);
		});
		await page.keyboard.press("Control+a");
		await page.keyboard.press("Control+c");
		await page.keyboard.press("Control+v");
		const later = editor(page).getByText("Needs a newer neod");
		await expect(later).toHaveCount(1);
		await expect(editor(page)).toContainText("last line");

		// Cut everything and put it back.
		await caretAtStart(page, "first line");
		await page.keyboard.press("Control+Shift+End");
		await page.keyboard.press("Control+x");
		await expect(later).toHaveCount(0);
		await page.keyboard.press("Control+v");
		await expect(later).toHaveCount(1);

		// Select the last block as a block (Escape) and move it over the later element with the keyboard's cut and paste.
		await block(page, "last line").click();
		await page.keyboard.press("Escape");
		await page.keyboard.press("Control+x");
		await expect(editor(page)).not.toContainText("last line");
		await caretAtStart(page, "first line");
		await page.keyboard.press("End");
		await page.keyboard.press("Enter");
		await page.keyboard.press("Control+v");
		await expect(editor(page)).toContainText("last line");
		await expect(later).toHaveCount(1);

		// Drag the later element by its handle to the top.
		await later.hover();
		const handle = page.getByRole("button", { name: "Drag to move the block" });
		await editor(page)
			.locator("div", { has: page.getByText("Needs a newer neod") })
			.filter({ has: handle })
			.last()
			.getByRole("button", { name: "Drag to move the block" })
			.first()
			.dragTo(block(page, "first line"), { targetPosition: { x: 40, y: 2 } });
		await expect(later).toHaveCount(1);
		await expect(editor(page)).toContainText(
			/Needs a newer neod[\s\S]*first line/,
		);
		await synced(page);

		await page.reload();
		await expect(later).toHaveCount(1);
		await expect(editor(page)).toContainText("first line");
	});

	test("on the phone: a version is opened from the list and going back returns to it", async ({
		page,
		server,
	}) => {
		const { keepNow } = await start(page, server, "Packing");
		await editor(page).click();
		await page.keyboard.type("Tent and stove");
		// The phone's status line has no word for it: the version can be kept once the server has the text.
		await expect(async () => keepNow("packed")).toPass();

		await openHistory(page);
		const row = history(page).getByRole("button", { name: "packed" });
		await row.click();
		await expect(history(page)).toHaveCount(0);
		await expect(then(page)).toContainText("Tent and stove");
		await page.getByRole("button", { name: "All versions" }).click();
		await expect(row).toBeFocused();
		await history(page).getByRole("button", { name: "Close history" }).click();
		await expect(editor(page)).toContainText("Tent and stove");
	});
});
