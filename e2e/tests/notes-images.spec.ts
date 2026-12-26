import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import {
	expect,
	pinDomTerminalRenderer,
	test,
} from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Pictures in a note: their menu (right click, the toolbar by keyboard, a long press on a phone), and copying text with
// pictures. The cases run in the desktop project, except those whose title says "on the phone".

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

const editor = (page: Page) => page.getByRole("textbox", { name: "Note text" });
const pictures = (page: Page) =>
	editor(page).locator('img[src^="/api/notes/files/"]');

async function createPage(page: Page, title: string) {
	await gotoApp(page, "/notes");
	await page.getByRole("button", { name: "New page" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New page" });
	await dialog.getByLabel("Title").fill(title);
	const from = page.url();
	await dialog.getByRole("button", { name: "Create" }).click();
	// Not the page that was open before: the new one comes a moment later.
	await expect(page).not.toHaveURL(from);
	// a click of our own: the page's own focus on a new page comes late on a busy machine
	await editor(page).click();
	await expect(editor(page)).toBeFocused();
}

/** Pastes a drawn picture (a coloured card with a word) into the editor and waits until it is shown. */
async function pastePicture(
	page: Page,
	name: string,
	colour: string,
	type = "image/png",
) {
	const before = await pictures(page).count();
	await page.evaluate(
		async (input) => {
			const canvas = document.createElement("canvas");
			canvas.width = 420;
			canvas.height = 180;
			const draw = canvas.getContext("2d") as CanvasRenderingContext2D;
			draw.fillStyle = input.colour;
			draw.fillRect(0, 0, 420, 180);
			draw.fillStyle = "#fff";
			draw.font = "bold 48px sans-serif";
			draw.fillText(input.name.split(".")[0] ?? "", 40, 105);
			const blob = await new Promise<Blob>((done) =>
				canvas.toBlob((made) => done(made as Blob), input.type),
			);
			const data = new DataTransfer();
			data.items.add(new File([blob], input.name, { type: input.type }));
			const box = document.querySelector(
				'[role="textbox"][aria-label="Note text"]',
			) as HTMLElement;
			box.dispatchEvent(
				new ClipboardEvent("paste", {
					clipboardData: data,
					bubbles: true,
					cancelable: true,
				}),
			);
		},
		{ name, colour, type },
	);
	await expect(pictures(page)).toHaveCount(before + 1);
	await expect
		.poll(() =>
			pictures(page)
				.nth(before)
				.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
		)
		.toBe(420);
}

const clipboardTypes = (page: Page) =>
	page.evaluate(async () =>
		(await navigator.clipboard.read()).flatMap((item) => [...item.types]),
	);

const emptyClipboard = (page: Page) =>
	page.evaluate(() => navigator.clipboard.writeText(""));

/** What Ctrl+V gets from the system clipboard, read in a box of its own. */
async function readClipboard(page: Page) {
	await page.evaluate(() => {
		const box = document.createElement("textarea");
		box.id = "clipboard-probe";
		box.addEventListener("paste", (event) => {
			event.preventDefault();
			box.dataset.html = event.clipboardData?.getData("text/html") ?? "";
			box.dataset.text = event.clipboardData?.getData("text/plain") ?? "";
		});
		document.body.append(box);
		box.focus();
	});
	await page.keyboard.press("ControlOrMeta+V");
	const probe = page.locator("#clipboard-probe");
	await expect(probe).toHaveAttribute("data-text", /./);
	return probe.evaluate((box: HTMLTextAreaElement) => {
		const made = { html: box.dataset.html ?? "", text: box.dataset.text ?? "" };
		box.remove();
		return made;
	});
}

/** A page with a line, a picture, a line, a picture and a line. */
async function pageWithTwoPictures(page: Page, title: string) {
	await createPage(page, title);
	for (const line of ["Look at these", "and then", "That is all"]) {
		if (line !== "Look at these") await page.keyboard.press("Enter");
		await page.keyboard.type(line);
	}
	for (const [line, name, colour] of [
		["Look at these", "boat.png", "#2f6f8f"],
		["and then", "house.png", "#8f4f2f"],
	] as const) {
		await editor(page).getByText(line).click();
		await page.keyboard.press("End");
		// Slate reads the cursor from the page at most every 100 ms
		await page.waitForTimeout(150);
		await pastePicture(page, name, colour);
	}
}

/** Selects the whole text the way a person does: the start of the first line, Shift+click at the end of the last. */
async function selectAllText(page: Page) {
	await editor(page)
		.getByText("Look at these")
		.click({ position: { x: 1, y: 8 } });
	await page.keyboard.press("Home");
	const last = editor(page).getByText("That is all");
	const box = await last.boundingBox();
	if (!box) throw new Error("no last line");
	await last.click({
		modifiers: ["Shift"],
		position: { x: box.width - 1, y: box.height / 2 },
	});
}

const LINES = [
	"Look at these",
	"[Image: boat.png]",
	"and then",
	"[Image: house.png]",
	"That is all",
];

/** The HTML holds the two pictures as data: addresses, each naming its line. */
async function expectTwoPictures(page: Page, html: string) {
	const found = await page.evaluate((source) => {
		const doc = new DOMParser().parseFromString(source, "text/html");
		return [...doc.querySelectorAll("img")].map((img) => ({
			src: img.getAttribute("src")?.slice(0, 22),
			line: img.getAttribute("data-neo-image-line"),
		}));
	}, html);
	expect(found).toEqual([
		{ src: "data:image/png;base64,", line: "1" },
		{ src: "data:image/png;base64,", line: "3" },
	]);
}

test.describe("Pictures in a note", () => {
	test("copying text with two pictures puts them on the clipboard, and a note takes them back as they were", async ({
		page,
		context,
		server,
	}) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await firstRunSetup(page, server);
		await pageWithTwoPictures(page, "Copy");
		const sources = await pictures(page).evaluateAll((all) =>
			all.map((img) => img.getAttribute("src")),
		);

		await selectAllText(page);
		await page.keyboard.press("ControlOrMeta+C");
		const copied = await readClipboard(page);
		expect(copied.text).toBe(LINES.join("\n"));
		await expectTwoPictures(page, copied.html);

		// The same from a selection of whole blocks (Escape, then Shift+Down).
		await emptyClipboard(page);
		await editor(page).getByText("Look at these").click();
		await page.keyboard.press("Escape");
		for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowDown");
		await page.keyboard.press("ControlOrMeta+C");
		const blocks = await readClipboard(page);
		expect(blocks.text).toBe(LINES.join("\n"));
		await expectTwoPictures(page, blocks.html);

		// Into a note: the same pictures again, by their address, nothing uploaded twice.
		await createPage(page, "Paste");
		await page.keyboard.press("ControlOrMeta+V");
		await expect(pictures(page)).toHaveCount(2);
		expect(
			await pictures(page).evaluateAll((all) =>
				all.map((img) => img.getAttribute("src")),
			),
		).toEqual(sources);
		expect(readdirSync(join(server.notesDir, "files"))).toHaveLength(2);
	});

	test("pasting that text into the terminal uploads the pictures and puts their paths on their lines", async ({
		page,
		context,
		server,
	}) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await pinDomTerminalRenderer(context);
		await firstRunSetup(page, server);
		await pageWithTwoPictures(page, "To the terminal");
		await selectAllText(page);
		await page.keyboard.press("ControlOrMeta+C");

		// by the dock, without a reload, as a person goes there: what was copied is still remembered
		await page
			.getByRole("toolbar", { name: "Dock" })
			.getByRole("button", { name: "Terminal" })
			.click();
		await page
			.getByRole("link", { name: /New session/ })
			.first()
			.click();
		const dialog = page.getByRole("dialog", { name: "New terminal session" });
		await dialog.getByLabel("Session name").fill("paste");
		await dialog
			.getByRole("button", { name: /^(Create|Start) session$/ })
			.click();
		await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
		await expect(page.locator(".trm-status")).toContainText("Controller");
		const rows = page.locator(".xterm-rows > div");
		// long paths wrap anywhere, so the rows are read as one string
		const screen = async () =>
			(await rows.allTextContents()).map((row) => row.trimEnd()).join("");
		// `cat` shows what arrives without running any of it; with no echo and no line buffering it appears once, as it is
		const listen = async () => {
			await page.locator(".xterm-screen").click();
			await page.keyboard.press("Control+C");
			await page.keyboard.type("stty -echo -icanon; clear; cat");
			await page.keyboard.press("Enter");
			await expect.poll(screen).not.toContain("stty");
		};
		const path = "\\/\\S+?\\/paste-\\d+-[0-9a-f]+\\.png";
		const pasted = new RegExp(`Look at these${path}and then${path}That is all`);
		const done = page.getByText("2 pictures pasted as paths");
		const hint = page.getByText(
			"To paste the pictures too, press Shift+Insert.",
		);

		// Ctrl+Shift+V gives the page the plain text only
		await listen();
		await page.keyboard.press("Control+Shift+V");
		await expect(done).toBeVisible();
		await expect.poll(screen).toMatch(pasted);
		expect(await screen()).not.toContain("[Image:");
		await expect(hint).toHaveCount(0);

		// after a reload, as in another tab, nothing is remembered: the text is pasted, and a word says what to press
		await page.reload();
		await expect(page.locator(".trm-status")).toContainText("Controller");
		await listen();
		await page.keyboard.press("Control+Shift+V");
		await expect(hint).toBeVisible();
		await expect.poll(screen).toContain("[Image: boat.png]");

		await listen();
		await page.keyboard.press("Shift+Insert");
		await expect(done).toBeVisible();
		await expect.poll(screen).toMatch(pasted);

		// a single file's message holds its whole path, which wraps inside it
		const chooser = page.waitForEvent("filechooser");
		await page.getByRole("button", { name: /Attach/ }).click();
		await (await chooser).setFiles({
			name: "note.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("x"),
		});
		const long = page.locator(".toast .tx", { hasText: /^Pasted as / });
		await expect(long).toBeVisible();
		expect(
			await long.evaluate((box) => box.scrollWidth - box.clientWidth),
		).toBeLessThanOrEqual(0);
	});

	test("the picture's entries by right click: copy, download with its name, open large", async ({
		page,
		context,
		server,
	}) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await firstRunSetup(page, server);
		await createPage(page, "Menu");
		await page.keyboard.type("Holiday");
		await page.keyboard.press("Enter");
		await pastePicture(page, "boat.jpg", "#2f6f8f", "image/jpeg");

		await pictures(page).first().click({ button: "right" });
		const menu = page.getByRole("menu");
		await expect(menu.getByRole("menuitem")).toContainText([
			"Copy image",
			"Download",
			"Open large",
			"Delete",
		]);

		await emptyClipboard(page);
		await menu.getByRole("menuitem", { name: "Copy image" }).click();
		await expect(page.getByText("Picture copied")).toBeVisible();
		// a JPEG went onto the clipboard as PNG
		expect(await clipboardTypes(page)).toContain("image/png");

		await pictures(page).first().click({ button: "right" });
		const [download] = await Promise.all([
			page.waitForEvent("download"),
			page.getByRole("menuitem", { name: "Download" }).click(),
		]);
		expect(download.suggestedFilename()).toBe("boat.jpg");

		await pictures(page).first().click({ button: "right" });
		await page.getByRole("menuitem", { name: "Open large" }).click();
		const viewer = page.getByRole("button", { name: "Download image" });
		await expect(viewer).toBeVisible();
		const [second] = await Promise.all([
			page.waitForEvent("download"),
			viewer.click(),
		]);
		expect(second.suggestedFilename()).toBe("boat.jpg");
	});

	test("the picture's entries by keyboard: its toolbar and the menu key", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await createPage(page, "Keys");
		await page.keyboard.type("Holiday");
		await page.keyboard.press("Enter");
		await pastePicture(page, "boat.png", "#2f6f8f");
		await editor(page).getByText("Holiday").click();
		await page.keyboard.press("End");
		await page.keyboard.press("ArrowDown");
		const open = page.getByRole("button", { name: "Open large" });
		await expect(open).toBeVisible();

		// from the text to the toolbar's button without a pointer
		for (let i = 0; i < 12; i++) {
			if (await open.evaluate((b) => b === document.activeElement)) break;
			await page.keyboard.press("Tab");
		}
		await expect(open).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(
			page.getByRole("button", { name: "Download image" }),
		).toBeVisible();
		await page.keyboard.press("Escape");

		await editor(page).getByText("Holiday").click();
		await page.keyboard.press("End");
		await page.keyboard.press("ArrowDown");
		// the editor knows where the cursor is once the toolbar is there
		await expect(open).toBeVisible();
		await page.keyboard.press("Shift+F10");
		await expect(
			page.getByRole("menuitem", { name: "Copy image" }),
		).toBeVisible();
	});

	test("a long press on the phone opens the sheet", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await createPage(page, "Phone");
		await page.keyboard.type("Holiday");
		await page.keyboard.press("Enter");
		await pastePicture(page, "boat.png", "#2f6f8f");
		const box = await pictures(page).first().boundingBox();
		if (!box) throw new Error("no picture");
		const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
		const touch = await page.context().newCDPSession(page);
		await touch.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: [at],
		});
		const sheet = page.getByRole("dialog", { name: "Picture" });
		await expect(sheet).toBeVisible();
		await touch.send("Input.dispatchTouchEvent", {
			type: "touchEnd",
			touchPoints: [],
		});
		// lifting the finger leaves the sheet open
		await expect(sheet).toBeVisible();
		for (const name of ["Copy image", "Download", "Open large"]) {
			await expect(sheet.getByRole("button", { name })).toBeVisible();
		}
		const [download] = await Promise.all([
			page.waitForEvent("download"),
			sheet.getByRole("button", { name: "Download" }).tap(),
		]);
		expect(download.suggestedFilename()).toBe("boat.png");
		await expect(sheet).toBeHidden();
	});
});
