import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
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
	await dialog.getByRole("button", { name: "Create" }).click();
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

test.describe("Pictures in a note", () => {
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
