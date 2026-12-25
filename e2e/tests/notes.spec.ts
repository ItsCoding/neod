import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, phoneDock } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Notes app on the mock host: the real server (tRPC router, the /ws/notes sync socket, the attachment routes, the
// JSON backup) with its files in a folder of the test (`server.notesDir`, the local fallback when no NAS share is chosen).
// The cases run in the desktop project, except those whose title says "on the phone", which run in the phone project. The
// layout rules for a narrow box are covered by the component tests.

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

/** A 1x1 PNG (magic bytes are what the server checks). */
const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const editor = (page: Page) => page.getByRole("textbox", { name: "Note text" });

/** Pastes a small picture into the note, as from the clipboard. */
async function pastePicture(page: Page): Promise<void> {
	await page.evaluate(async (b64) => {
		const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
		const data = new DataTransfer();
		data.items.add(new File([bytes], "dot.png", { type: "image/png" }));
		const box = document.querySelector(
			'[role="textbox"][aria-label="Note text"]',
		) as HTMLElement;
		box.focus();
		box.dispatchEvent(
			new ClipboardEvent("paste", {
				clipboardData: data,
				bubbles: true,
				cancelable: true,
			}),
		);
	}, PNG_BASE64);
}

/** Notes tab > New page > title > Create; ends in the empty editor of the new page. Returns the note id. */
async function createPage(page: Page, title: string): Promise<string> {
	await page.getByRole("button", { name: "New page" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New page" });
	await dialog.getByLabel("Title").fill(title);
	await dialog.getByRole("button", { name: "Create" }).click();
	// the page before this one has an address and a text box too: wait until the dialog is gone and the new page is the one shown
	await expect(dialog).toBeHidden();
	await expect(
		page.getByRole("heading", { level: 1, name: title, exact: true }),
	).toBeVisible();
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}$/);
	await expect(editor(page)).toBeFocused();
	await expect(editor(page)).toBeVisible();
	return new URL(page.url()).pathname.split("/").pop() ?? "";
}

/**
 * How far the drawn remote caret is from the end of the text node that contains `marker` (viewport pixels), or null when
 * either is missing. The caret overlay is measured against the real text, so a wrong origin shows as a big number.
 */
function caretGap(page: Page, marker: string) {
	return page.evaluate((needle) => {
		const caret = document
			.querySelector("[data-remote-caret]")
			?.getBoundingClientRect();
		const box = document.querySelector(
			'[role="textbox"][aria-label="Note text"]',
		);
		const walker = document.createTreeWalker(box as Node, NodeFilter.SHOW_TEXT);
		let last: Text | null = null;
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			if ((n.textContent ?? "").includes(needle)) last = n as Text;
		}
		if (!caret || !last) return null;
		const range = document.createRange();
		range.setStart(last, last.length);
		range.collapse(true);
		const end = range.getClientRects().item(0) ?? range.getBoundingClientRect();
		return {
			dx: Math.abs(caret.left - end.right),
			dy: Math.abs(caret.top - end.top),
		};
	}, marker);
}

async function openNotes(page: Page) {
	await gotoApp(page, "/notes");
	await expect(page).toHaveURL(/\/notes$/);
	await expect(
		page.getByRole("complementary", { name: "Notes sidebar" }),
	).toBeVisible();
}

test.describe("Notes", () => {
	test("write, see it live in a second tab, paste an image, and the JSON backup lands in the notes folder", async ({
		page,
		context,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		await expect(page.getByText("No notes yet")).toBeVisible();
		const id = await createPage(page, "Trip plan");

		await editor(page).click();
		await page.keyboard.type("Pack the tent");
		await expect(page.getByRole("status", { name: "Status" })).toContainText(
			"Synced",
		);

		// A second tab of the same browser: the text is there, and the two see each other.
		const other = await context.newPage();
		await other.goto(`/notes/${id}`);
		await expect(editor(other)).toContainText("Pack the tent");
		await expect(
			other.getByRole("list", { name: "Also in this page" }),
		).toBeVisible();
		await expect(
			page.getByRole("list", { name: "Also in this page" }),
		).toBeVisible();

		// Typing in one shows in the other without a reload.
		await editor(page).click();
		await page.keyboard.press("End");
		await page.keyboard.type(" and the stove");
		await expect(editor(other)).toContainText("Pack the tent and the stove");
		await other.close();

		// A pasted image is uploaded and shown from the panel's own address.
		await pastePicture(page);
		const image = editor(page).locator('img[src^="/api/notes/files/"]');
		await expect(image).toBeVisible();
		const src = await image.getAttribute("src");
		// Fetched by the page itself, as the browser does for the <img>: the route wants a same-origin request.
		const served = await page.evaluate(async (url) => {
			const response = await fetch(url ?? "");
			return {
				status: response.status,
				type: response.headers.get("content-type"),
			};
		}, src);
		expect(served).toEqual({ status: 200, type: "image/png" });
		expect(readdirSync(join(server.notesDir, "files"))).toHaveLength(1);

		// The JSON backup is written a few seconds after the last edit.
		const copy = join(server.notesDir, "Trip plan.json");
		await expect
			.poll(() => existsSync(copy) && readFileSync(copy, "utf8"), {
				timeout: 30_000,
			})
			.toContain("Pack the tent and the stove");
		const backup = JSON.parse(readFileSync(copy, "utf8")) as {
			format: string;
			title: string;
			files: { name: string; storedName: string }[];
		};
		expect(backup).toMatchObject({
			format: "neo-notes-page",
			title: "Trip plan",
		});
		// the attachment is listed, and its file is next to the pages under the stored name
		expect(backup.files).toHaveLength(1);
		expect(backup.files[0]?.name).toBe("dot.png");
		expect(backup.files[0]?.storedName).toMatch(/^[0-9a-f]{32}\.png$/);
		expect(
			existsSync(
				join(server.notesDir, "files", backup.files[0]?.storedName ?? "x"),
			),
		).toBe(true);
	});

	test("a page is switched to full width, keeps it, and new pages start with it", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		// a small window has little room beside the text to begin with
		const maximize = () =>
			page.getByRole("button", { name: "Maximize" }).last().click();
		await maximize();
		const before = await createPage(page, "Made before");
		await createPage(page, "Wide");
		await editor(page).pressSequentially("a line of text");
		await expect(editor(page)).toContainText("a line of text");
		const button = page.getByRole("button", { name: "Full width" });
		// the paragraph is a block: its box is the text column
		const line = () =>
			editor(page)
				.locator("[data-slate-node=element]")
				.first()
				.evaluate((el) => el.getBoundingClientRect().width);
		await expect(button).toHaveAttribute("aria-pressed", "false");
		const normal = await line();
		await button.click();
		await expect(button).toHaveAttribute("aria-pressed", "true");
		await expect.poll(line).toBeGreaterThan(normal + 100);
		const wide = await line();

		await page.reload();
		await expect(editor(page)).toContainText("a line of text");
		await expect(button).toHaveAttribute("aria-pressed", "true");
		await expect.poll(line).toBeCloseTo(wide, 0);

		// the drag handle still fits beside the text
		await editor(page).getByText("a line of text").hover();
		const handle = await page
			.getByRole("button", { name: "Drag to move the block" })
			.first()
			.boundingBox();
		const box = await editor(page).boundingBox();
		expect(handle?.x ?? 0).toBeGreaterThanOrEqual(box?.x ?? Infinity);

		await createPage(page, "Made after");
		await expect(button).toHaveAttribute("aria-pressed", "true");

		await gotoApp(page, `/notes/${before}`);
		await expect(editor(page)).toBeVisible();
		await expect(button).toHaveAttribute("aria-pressed", "false");
	});

	test("on the phone there is no full width button", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/notes");
		await createPage(page, "Small");
		await expect(page.getByRole("button", { name: "Rename" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Full width" })).toHaveCount(
			0,
		);
	});

	test("typing right after Create lands in the new page's body", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		await createPage(page, "Straight in");
		// the page is focused once its editor is ready; a person types after that moment
		await expect(editor(page)).toBeFocused();
		await page.keyboard.type("no click needed");
		await expect(editor(page)).toContainText("no click needed");
	});

	test("deleting one selected line of a page written with Enter leaves the others", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		await createPage(page, "Lines");
		const synced = expect(page.getByRole("status", { name: "Status" }));
		const lines = editor(page).locator("[data-block-id]");

		await editor(page).click();
		await page.keyboard.type("one");
		await page.keyboard.press("Enter");
		await page.keyboard.type("two");
		await synced.toContainText("Synced");
		// written on in a second sitting: what Enter makes of a stored line must not share its id
		await page.reload();
		await editor(page).getByText("two").click();
		await page.keyboard.press("End");
		for (const word of ["three", "four"]) {
			await page.keyboard.press("Enter");
			await page.keyboard.type(word);
		}
		await expect(lines).toHaveText(["one", "two", "three", "four"]);
		await synced.toContainText("Synced");
		await page.reload();
		await expect(lines).toHaveText(["one", "two", "three", "four"]);

		await editor(page).getByText("three").click();
		await page.keyboard.press("Escape");
		await page.keyboard.press("Delete");
		await expect(lines).toHaveText(["one", "two", "four"]);
		await page.reload();
		await expect(lines).toHaveText(["one", "two", "four"]);
	});

	// The browser keeps one list of undo steps for the whole document. jsdom has none, so only a real browser can show this.
	test("undo in a field beside the note never takes back the note's text", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		await createPage(page, "Kept");
		const synced = expect(page.getByRole("status", { name: "Status" }));
		const text = "Text that must stay";

		await editor(page).click();
		await page.keyboard.type(text);
		await synced.toContainText("Synced");
		const undoOften = async () => {
			for (let n = 0; n < 40; n++) await page.keyboard.press("Control+z");
		};
		const stays = async () => {
			await expect(editor(page)).toContainText(text);
			await synced.toContainText("Synced");
			await page.reload();
			await expect(editor(page)).toContainText(text);
		};

		const tag = page.getByRole("combobox", { name: "Add a tag" });
		await tag.click();
		await page.keyboard.type("week");
		await undoOften();
		await expect(tag).toHaveValue("");
		// the field's own redo still works
		await page.keyboard.press("Control+Shift+z");
		await expect(tag).not.toHaveValue("");
		await stays();

		await editor(page).getByText(text).click();
		await page.keyboard.press("End");
		await page.keyboard.type(" more");
		const search = page.getByRole("searchbox", { name: "Search notes" });
		await search.click();
		await page.keyboard.type("kep");
		await undoOften();
		await expect(search).toHaveValue("");
		await expect(editor(page)).toContainText(`${text} more`);
		await stays();

		// with the keyboard nowhere in particular, after a field
		await editor(page).getByText(text).click();
		await page.keyboard.press("End");
		await page.keyboard.type(" still");
		await search.click();
		await page.evaluate(() => (document.activeElement as HTMLElement).blur());
		await undoOften();
		await expect(editor(page)).toContainText(`${text} more still`);

		// the browser's own Edit > Undo, as an editing command without a key
		const cdp = await page.context().newCDPSession(page);
		const menuUndo = async () => {
			for (const type of ["keyDown", "keyUp"] as const)
				await cdp.send("Input.dispatchKeyEvent", {
					type,
					commands: type === "keyDown" ? ["undo"] : [],
				});
		};
		await editor(page).getByText(text).click();
		await page.keyboard.press("End");
		await page.keyboard.type(" menu");
		await search.click();
		for (let n = 0; n < 20; n++) await menuUndo();
		await expect(editor(page)).toContainText(`${text} more still menu`);
		// ... while in the text it undoes, as before
		await editor(page).getByText(text).click();
		await menuUndo();
		await expect(editor(page)).not.toContainText("menu");

		// Ctrl+Z in the text goes on as before
		await page.keyboard.press("End");
		await page.keyboard.press("Enter");
		await page.keyboard.type("gone again");
		await page.keyboard.press("Control+z");
		await expect(editor(page)).not.toContainText("gone again");
		await page.keyboard.press("Control+Shift+z");
		await expect(editor(page)).toContainText("gone again");

		// a block removed by the keyboard comes back with it
		await editor(page).getByText("gone again").click();
		await page.keyboard.press("Escape");
		await page.keyboard.press("Delete");
		await expect(editor(page)).not.toContainText("gone again");
		await page.keyboard.press("Control+z");
		await expect(editor(page)).toContainText("gone again");
	});

	test("undo in a picture's caption never takes back the note's text", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		await createPage(page, "Captioned");
		const synced = expect(page.getByRole("status", { name: "Status" }));
		await editor(page).click();
		await page.keyboard.type("Above the picture");
		await page.keyboard.press("Enter");
		await pastePicture(page);
		const image = editor(page).locator('img[src^="/api/notes/files/"]');
		await expect(image).toBeVisible();
		await synced.toContainText("Synced");

		await image.click();
		await page.getByRole("button", { name: "Caption", exact: true }).click();
		const caption = page.getByPlaceholder("Write a caption...");
		await expect(caption).toBeFocused();
		await page.keyboard.type("dot");
		await expect(caption).toHaveValue("dot");
		for (let n = 0; n < 40; n++) await page.keyboard.press("Control+z");
		await expect(editor(page)).toContainText("Above the picture");
		// ... also after leaving the caption by a click beside the note
		await page.locator("h1.nt-name").click();
		for (let n = 0; n < 40; n++) await page.keyboard.press("Control+z");
		await expect(editor(page)).toContainText("Above the picture");
		await expect(image).toBeVisible();
		await synced.toContainText("Synced");
		await page.reload();
		await expect(editor(page)).toContainText("Above the picture");
		await expect(image).toBeVisible();
	});

	// A desktop window keeps the focus on its own body or on a button after a click beside the text.
	for (const where of ["a desktop window", "the plain page"] as const) {
		test.describe(`undo after a click beside the note, in ${where}`, () => {
			if (where === "the plain page")
				test.use({ serverEnv: { NEO_FEATURES: "home,settings,notes" } });

			test("Ctrl+Z still undoes what was typed into the note", async ({
				page,
				server,
			}) => {
				await firstRunSetup(page, server);
				await openNotes(page);
				await createPage(page, "Beside");
				await editor(page).click();
				await page.keyboard.type("Start");

				const sidebar = page.getByRole("complementary", {
					name: "Notes sidebar",
				});
				const beside: [string, () => Promise<unknown>][] = [
					["title", () => page.locator("h1.nt-name").click()],
					[
						"status",
						() => page.getByRole("status", { name: "Status" }).click(),
					],
					[
						"sidebar space",
						async () => {
							const box = await sidebar.boundingBox();
							if (!box) throw new Error("no sidebar");
							await page.mouse.click(
								box.x + box.width / 2,
								box.y + box.height / 2,
							);
						},
					],
					[
						"sidebar button",
						() =>
							sidebar
								.getByRole("button", { name: "Notes", exact: true })
								.click(),
					],
					[
						"menu",
						async () => {
							await page.getByRole("button", { name: "Page actions" }).click();
							await expect(page.getByRole("menu")).toBeVisible();
							await page.keyboard.press("Escape");
							await expect(page.getByRole("menu")).toHaveCount(0);
						},
					],
				];
				if (where === "a desktop window")
					beside.push([
						"title bar",
						() =>
							page
								.locator(".wm-bar")
								.filter({ hasText: "Notes" })
								.click({ position: { x: 400, y: 8 } }),
					]);

				const note = editor(page);
				for (const [name, click] of beside) {
					await note.locator("[data-block-id]").last().click();
					await page.keyboard.press("End");
					await page.keyboard.press("Enter");
					const word = `after ${name}`;
					await page.keyboard.type(word);
					await click();
					await page.keyboard.press("Control+z");
					await expect(note, name).not.toContainText(word);
					await page.keyboard.press("Control+Shift+z");
					await expect(note, `redo, ${name}`).toContainText(word);
					await expect(note).toContainText("Start");
				}
			});
		});
	}

	test("a right click on a line in a table cell is about that line, not the table", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		await createPage(page, "Cells");
		const synced = expect(page.getByRole("status", { name: "Status" }));
		await editor(page).click();
		await page.keyboard.type("/table");
		await page.getByRole("option", { name: "Table", exact: true }).click();
		// the cursor is in the table's first cell
		const cell = editor(page).locator("td", { hasText: "first line" });
		await expect(editor(page).locator("table")).toBeVisible();
		await page.keyboard.type("first line");
		await page.keyboard.press("Enter");
		await page.keyboard.type("second line");
		await synced.toContainText("Synced");

		// in the line with the cursor the browser's own menu is meant
		const prevented = () =>
			page.evaluate(
				() =>
					new Promise<boolean>((resolve) =>
						document.addEventListener(
							"contextmenu",
							(event) => setTimeout(() => resolve(event.defaultPrevented)),
							{ capture: true, once: true },
						),
					),
			);
		const inLine = prevented();
		await cell.getByText("second line").click({ button: "right" });
		expect(await inLine).toBe(false);
		await expect(page.getByRole("menu")).toHaveCount(0);

		await page.reload();
		await cell.getByText("second line").click({ button: "right" });
		await page.getByRole("menuitem", { name: "Delete" }).click();
		await expect(editor(page)).not.toContainText("second line");
		await expect(cell).toContainText("first line");
		await synced.toContainText("Synced");
		await page.reload();
		await expect(cell).toContainText("first line");
		await expect(editor(page)).not.toContainText("second line");
	});

	test("folders, tags, search, the trash and the device name", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);

		await page.getByRole("button", { name: "New folder" }).click();
		const folder = page.getByRole("dialog", { name: "New folder" });
		await folder.getByLabel("Title").fill("Work");
		await folder.getByRole("button", { name: "Create" }).click();
		const tree = page.getByRole("tree", { name: "Notes" });
		await expect(tree.getByRole("treeitem", { name: /Work/ })).toBeVisible();

		// A new page goes into the folder of the open item; open the folder's blank page and add one.
		await tree.getByRole("treeitem", { name: /Work/ }).click();
		await createPage(page, "Standup");
		await expect(tree.getByRole("treeitem", { name: /Standup/ })).toBeVisible();

		// A tag on the open page, and the tag filter finds it.
		await page.getByRole("combobox", { name: "Add a tag" }).fill("weekly");
		await page.keyboard.press("Enter");
		await expect(
			page.getByRole("list", { name: "Tags" }).getByText("weekly"),
		).toBeVisible();
		await page
			.getByRole("group", { name: "Filter by tag" })
			.getByRole("button", { name: /^weekly/ })
			.click();
		await expect(
			page
				.getByRole("list", { name: "Search results" })
				.getByRole("button", { name: /Standup/ }),
		).toBeVisible();
		await page
			.getByRole("group", { name: "Filter by tag" })
			.getByRole("button", { name: /^weekly/ })
			.click();

		// Search by title opens the hit.
		await page.getByRole("searchbox", { name: "Search notes" }).fill("stand");
		await page
			.getByRole("list", { name: "Search results" })
			.getByRole("button", { name: /Standup/ })
			.click();
		await expect(editor(page)).toBeVisible();

		// To the trash and back.
		await page.getByRole("searchbox", { name: "Search notes" }).fill("");
		await tree.getByRole("treeitem", { name: /Standup/ }).focus();
		await page.keyboard.press("Delete");
		await expect(page.getByText(/"Standup" moved to the trash/)).toBeVisible();
		await page.getByRole("button", { name: /^Trash/ }).click();
		await page.getByRole("button", { name: "Restore Standup" }).click();
		await appFrame(page, "notes")
			.getByRole("button", { name: "Notes", exact: true })
			.click();
		await expect(tree.getByRole("treeitem", { name: /Standup/ })).toBeVisible();

		// The device name is remembered by this browser.
		await page.getByRole("button", { name: "Notes settings" }).click();
		const settings = page.getByRole("dialog", { name: "Notes settings" });
		await settings
			.getByLabel("Name shown next to your cursor")
			.fill("Study desk");
		await settings.getByRole("button", { name: "Save" }).click();
		await expect(page.getByText("Name saved")).toBeVisible();
		await expect
			.poll(() =>
				page.evaluate(() => localStorage.getItem("neo.notes.device-label")),
			)
			.toBe("Study desk");
	});

	test("the other device's cursor is drawn where its caret really is", async ({
		page,
		context,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		const id = await createPage(page, "Cursors");
		await editor(page).click();
		await page.keyboard.type("first line");
		await page.keyboard.press("Enter");
		await page.keyboard.type("second line");
		await expect(page.getByRole("status", { name: "Status" })).toContainText(
			"Synced",
		);

		const other = await context.newPage();
		await other.goto(`/notes/${id}`);
		await expect(editor(other)).toContainText("second line");
		await editor(other).click();
		await other.keyboard.press("ControlOrMeta+End");
		await other.keyboard.type("!");

		// In the first tab the remote caret is at the end of "second line!", not somewhere in the empty page.
		const remote = page.locator("[data-remote-caret]");
		await expect(remote).toBeVisible();
		await expect(editor(page)).toContainText("second line!");
		const where = () => caretGap(page, "second line");
		await expect.poll(async () => (await where())?.dx ?? 999).toBeLessThan(8);
		await expect.poll(async () => (await where())?.dy ?? 999).toBeLessThan(8);

		// It keeps up when the window is resized and when the other device types more.
		await page.setViewportSize({ width: 1100, height: 700 });
		await other.keyboard.type(" and more words to push the line along");
		await expect(editor(page)).toContainText("and more words");
		await expect.poll(async () => (await where())?.dx ?? 999).toBeLessThan(8);
		await expect.poll(async () => (await where())?.dy ?? 999).toBeLessThan(8);
	});

	test("the other device's cursor stays on its caret in a long page with a list, and when either side scrolls", async ({
		page,
		context,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		const id = await createPage(page, "Long page");
		await editor(page).click();
		for (let i = 1; i <= 30; i++) {
			await page.keyboard.type(`paragraph ${i}`);
			await page.keyboard.press("Enter");
		}
		await page.keyboard.type("- list item one");
		await page.keyboard.press("Enter");
		await page.keyboard.type("list item two");
		await expect(page.getByRole("status", { name: "Status" })).toContainText(
			"Synced",
		);

		const other = await context.newPage();
		await other.goto(`/notes/${id}`);
		await expect(editor(other)).toContainText("list item two");
		// a click at the right end of the last item puts the caret after its last letter (End does not move it in a long page here)
		const last = other.getByText("list item two");
		const box = await last.boundingBox();
		if (!box) throw new Error("the last item is not on the page");
		await last.click({ position: { x: box.width - 1, y: box.height / 2 } });
		await other.keyboard.type("!");
		await expect(editor(page)).toContainText("list item two!");
		await expect(page.locator("[data-remote-caret]")).toBeVisible();

		const near = async () => {
			const gap = await caretGap(page, "list item two");
			return gap ? Math.max(gap.dx, gap.dy) : 999;
		};
		await expect.poll(near).toBeLessThan(8);

		// Scroll the first tab's editor to the top and back: the caret stays on its text.
		const scrollTo = (top: number) =>
			page.evaluate((y) => {
				const overlay = document.querySelector("[data-remote-cursors]");
				overlay?.parentElement?.scrollTo({ top: y });
			}, top);
		await scrollTo(0);
		await expect.poll(near).toBeLessThan(8);
		await scrollTo(100000);
		await expect.poll(near).toBeLessThan(8);

		// A narrower window reflows the text.
		await page.setViewportSize({ width: 900, height: 700 });
		await expect.poll(near).toBeLessThan(8);

		// Text typed above the other device's caret pushes it down; the cursor goes down with its text.
		await page.getByText("paragraph 1", { exact: true }).click();
		await page.keyboard.press("Home");
		await page.keyboard.type("inserted above");
		await page.keyboard.press("Enter");
		await page.keyboard.type("and a second inserted line");
		await page.keyboard.press("Enter");
		await expect(editor(other)).toContainText("and a second inserted line");
		await expect.poll(near).toBeLessThan(8);
	});

	test("a Desktop window opens a note by its address", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await openNotes(page);
		const id = await createPage(page, "Deep link");
		await editor(page).click();
		await page.keyboard.type("Found by address");
		await expect(page.getByRole("status", { name: "Status" })).toContainText(
			"Synced",
		);

		await page.goto(`/desktop?open=/notes/${id}`);
		const win = page
			.getByRole("region", { name: "Notes", exact: true })
			.and(page.locator("section.wm-win"));
		await expect(win).toBeVisible();
		await expect(win.getByRole("textbox", { name: "Note text" })).toContainText(
			"Found by address",
		);
		// The same page is the open one in the tree of the window.
		await expect(
			win.getByRole("treeitem", { name: /Deep link/ }),
		).toHaveAttribute("aria-selected", "true");
	});
});

test.describe("Notes in the native shell", () => {
	test("the tree is the window's sidebar and a page opens in the same window", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/notes");
		const frame = appFrame(page, "notes");
		const side = frame.locator(".nx-side");
		await expect(
			side.getByRole("complementary", { name: "Notes sidebar" }),
		).toBeVisible();
		await side.getByRole("button", { name: "New page" }).first().click();
		const dialog = page.getByRole("dialog", { name: "New page" });
		await dialog.getByLabel("Title").fill("In the sidebar");
		await dialog.getByRole("button", { name: "Create" }).click();
		// the page is in the main column, the tree stays in the sidebar, and it is still the one Notes window
		await expect(
			frame.locator(".nx-main").getByRole("textbox", { name: "Note text" }),
		).toBeVisible();
		await expect(
			side.getByRole("treeitem", { name: /In the sidebar/ }),
		).toHaveAttribute("aria-selected", "true");
		await expect(frame.locator(".nx-main").getByRole("tree")).toHaveCount(0);
		await expect(
			page.locator("section.wm-win").filter({ has: frame }),
		).toHaveCount(1);
	});

	test("Notes on the phone: the tree is the root, a page is pushed on it and the navigation bar goes back", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/notes");
		const frame = appFrame(page, "notes");
		await expect(
			frame.getByRole("heading", { name: "Notes", exact: true, level: 1 }),
		).toBeVisible();
		await expect(phoneDock(page)).toBeVisible();
		await frame.getByRole("button", { name: "New page" }).first().click();
		const dialog = page.getByRole("dialog", { name: "New page" });
		await dialog.getByLabel("Title").fill("Pocket page");
		await dialog.getByRole("button", { name: "Create" }).click();
		await expect(
			frame.getByRole("textbox", { name: "Note text" }),
		).toBeVisible();
		// the page has no back button of its own; the navigation bar's Back returns to the list
		await expect(
			frame.getByRole("button", { name: "Back to the list" }),
		).toHaveCount(0);
		await page.getByRole("button", { name: "Back to Notes" }).click();
		await expect(frame.getByRole("tree", { name: "Notes" })).toBeVisible();
		await expect(frame.getByText("Pocket page").first()).toBeVisible();
	});
});

test.describe("Notes switched off", () => {
	test.use({ serverEnv: { NEO_FEATURES: "home,settings" } });

	test("has no app, says so on the address, and the router answers 404", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await expect(page.getByRole("button", { name: /^Notes\b/ })).toHaveCount(0);
		await page.goto("/notes");
		await expect(page.getByText("Notes is switched off")).toBeVisible();
		await expect(appFrame(page, "notes")).toHaveCount(0);
		const refused = await page.request.get("/trpc/notes.tree");
		expect(refused.status()).toBe(404);
	});
});
