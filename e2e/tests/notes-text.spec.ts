import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Colours, emoji, dates, the table of contents, find and replace and the toolbar of a phone in the built app: under the
// panel's own content security policy, nothing from outside, and a second tab of the browser sees the same. The cases run
// in the desktop project, except those whose title says "on the phone".

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

const editor = (page: Page) => page.getByRole("textbox", { name: "Note text" });

async function newPage(page: Page, title: string) {
	await page.getByRole("button", { name: "New page" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New page" });
	await dialog.getByLabel("Title").fill(title);
	const from = page.url();
	await dialog.getByRole("button", { name: "Create" }).click();
	await expect(page).not.toHaveURL(from);
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}$/);
	await expect(editor(page)).toBeVisible();
	await editor(page).click();
}

/** What the page did that it must not: a refused load, a request to another server, a script error. */
function watch(page: Page, origin: string) {
	const faults: string[] = [];
	page.on("request", (request) => {
		const url = request.url();
		if (!/^(blob|data):/.test(url) && new URL(url).origin !== origin)
			faults.push(`outside: ${url}`);
	});
	page.on("console", (message) => {
		if (message.text().includes("Content Security Policy"))
			faults.push(message.text());
	});
	page.on("pageerror", (error) => faults.push(error.message));
	return faults;
}

async function slash(page: Page, name: string) {
	await page.keyboard.type("/");
	const search = page.locator('[role="combobox"][aria-autocomplete="list"]');
	await search.pressSequentially(name);
	await page.getByRole("option", { name, exact: true }).click();
}

/** Whether the last Ctrl+F was taken from the browser. */
async function pressCtrlF(page: Page) {
	await page.evaluate(() => {
		const seen = window as unknown as { taken?: boolean };
		seen.taken = undefined;
		// added after the page's own, in the same phase: it sees what that did
		const once = (event: KeyboardEvent) => {
			if (event.key.toLowerCase() !== "f") return;
			window.removeEventListener("keydown", once, true);
			seen.taken = event.defaultPrevented;
		};
		window.addEventListener("keydown", once, true);
	});
	await page.keyboard.press("Control+f");
	return page.evaluate(() => (window as unknown as { taken?: boolean }).taken);
}

test("colours, an emoji, a date, the contents and find and replace work and sync, with nothing from outside", async ({
	page,
	context,
	server,
}) => {
	await firstRunSetup(page, server);
	const origin = new URL(server.baseURL).origin;
	const faults = watch(page, origin);
	await gotoApp(page, "/notes");
	await newPage(page, "Garden");

	await page.keyboard.type("# Beans");
	await page.keyboard.press("Enter");
	await page.keyboard.type("Sow beans on // ");
	await expect(
		editor(page).getByRole("button", { name: /^Date / }),
	).toBeVisible();
	// without a mouse: onto the date and Enter opens its field
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("Enter");
	await expect(page.getByLabel("Day")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByLabel("Day")).toHaveCount(0);
	// and typing goes on in the page
	await page.keyboard.type(" and water :seedl");
	await expect(page.getByRole("listbox", { name: "Emoji" })).toBeVisible();
	await page.keyboard.press("Enter");
	await expect(editor(page)).toContainText("and water 🌱");

	// colour for selected text
	await page.keyboard.press("Enter");
	await page.keyboard.type("red beans");
	await page.keyboard.press("Shift+Home");
	await page
		.getByRole("button", { name: "Text and background colour" })
		.first()
		.click();
	await page.getByRole("button", { name: "Text red" }).click();
	await expect(editor(page).locator('[data-text-color="red"]')).toHaveText(
		"red beans",
	);
	await page.keyboard.press("End");
	await page.keyboard.press("Enter");

	await slash(page, "Table of contents");
	await expect(
		page.getByRole("navigation", { name: "Table of contents" }),
	).toContainText("Beans");

	// Ctrl+F is the page's while the keyboard is in it
	await editor(page).getByText("red beans").click();
	expect(await pressCtrlF(page)).toBe(true);
	const find = page.getByRole("searchbox", { name: "Find in this page" });
	await expect(find).toBeFocused();
	await find.fill("beans");
	await expect(page.getByTestId("find-count")).toHaveText("1 of 3");
	await expect(editor(page).locator('[data-find="current"]')).toHaveCount(1);
	await page.getByRole("textbox", { name: "Replace with" }).fill("peas");
	await page.getByRole("button", { name: "Replace all" }).click();
	await expect(editor(page)).toContainText("Sow peas on");
	await expect(editor(page)).toContainText("red peas");
	await find.press("Escape");
	await expect(find).toHaveCount(0);
	// and the browser's after Escape, until the page is used again
	expect(await pressCtrlF(page)).toBe(false);
	await page.keyboard.press("ControlOrMeta+z");
	await expect(editor(page)).toContainText("Sow beans on");
	await expect(editor(page)).toContainText("red beans");

	const other = await context.newPage();
	const otherFaults = watch(other, origin);
	await gotoApp(other, page.url().slice(origin.length));
	await expect(editor(other)).toContainText("and water 🌱");
	await expect(editor(other).locator('[data-text-color="red"]')).toHaveText(
		"red beans",
	);
	await expect(
		editor(other).getByRole("button", { name: /^Date / }),
	).toBeVisible();
	expect([...faults, ...otherFaults]).toEqual([]);
});

test("the toolbar scrolls and the menu is a sheet on the phone", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	const faults = watch(page, new URL(server.baseURL).origin);
	await gotoApp(page, "/notes");
	await newPage(page, "Phone");

	const row = page.locator("[data-tb-scroll]");
	await expect(row).toBeVisible();
	expect(
		await row.evaluate((el) => el.scrollWidth > el.clientWidth),
	).toBeTruthy();
	await expect(page.getByRole("button", { name: "More tools" })).toHaveCount(0);

	await editor(page).click();
	await page.keyboard.type("/");
	const list = page.getByRole("listbox").filter({ hasText: "Heading 1" });
	await expect(list).toBeVisible();
	const box = await list.boundingBox();
	const view = page.viewportSize();
	expect(box && view).toBeTruthy();
	expect(box?.x).toBe(0);
	expect(box?.width).toBe(view?.width);
	expect(
		Math.abs((box?.y ?? 0) + (box?.height ?? 0) - (view?.height ?? 0)),
	).toBeLessThan(2);
	// nothing is wider than the screen
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBeTruthy();
	await page.keyboard.press("Escape");
	await expect(editor(page)).toBeFocused();
	await page.keyboard.press("Backspace");

	// a match far above is brought into sight, under the toolbar and the search
	await page.keyboard.type("turnip");
	for (let n = 0; n < 40; n++) await page.keyboard.press("Enter");
	await page.keyboard.type("end");
	const open = page.getByRole("button", { name: "Find in page" });
	await open.click();
	await page
		.getByRole("searchbox", { name: "Find in this page" })
		.fill("turnip");
	const match = page.locator('[data-find="current"]');
	const bar = page.getByRole("search", { name: "Find and replace" });
	await expect
		.poll(async () => {
			const at = await match.boundingBox();
			const under = await bar.boundingBox();
			return !!at && !!under && at.y >= under.y + under.height;
		})
		.toBe(true);
	// and again when the search is opened on it a second time
	await page.getByRole("button", { name: "Close the search" }).click();
	await editor(page).getByText("end").click();
	await open.click();
	await expect(match).toBeInViewport();
	await expect
		.poll(async () => {
			const at = await match.boundingBox();
			const under = await bar.boundingBox();
			return !!at && !!under && at.y >= under.y + under.height;
		})
		.toBe(true);
	expect(faults).toEqual([]);
});

test("typing elsewhere with the search open does not jump back to the match", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Long");
	await page.keyboard.type("top");
	for (let i = 0; i < 45; i++) await page.keyboard.press("Enter");
	await page.keyboard.type("needle");
	await pressCtrlF(page);
	const field = page.getByRole("searchbox", { name: "Find in this page" });
	await field.fill("needle");
	const match = editor(page).getByText("needle");
	await expect(match).toBeInViewport();
	await editor(page).getByText("top", { exact: true }).click();
	await page.keyboard.press("End");
	await expect(match).not.toBeInViewport();
	// every new line moves the match down the page, as another device's typing does
	await page.keyboard.press("Enter");
	await page.waitForTimeout(900);
	await expect(match).not.toBeInViewport();
	// asked for, it goes there, also when it is the only one
	await page.getByRole("button", { name: "Next match" }).click();
	await expect(match).toBeInViewport();
});

test("a match of the search on coloured text can be read", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Colours");
	await page.keyboard.type("red beans");
	await page.keyboard.press("Shift+Home");
	for (const name of ["Text red", "Background blue"]) {
		await page
			.getByRole("button", { name: "Text and background colour" })
			.first()
			.click();
		await page.getByRole("button", { name }).click();
	}
	await page.keyboard.press("End");
	await pressCtrlF(page);
	await page
		.getByRole("searchbox", { name: "Find in this page" })
		.fill("beans");
	// what the words are drawn with, and every ground between them and the mark of the match
	const look = () =>
		editor(page)
			.locator('[data-find="current"]')
			.evaluate((mark) => {
				let inner: Element = mark;
				while (inner.firstElementChild) inner = inner.firstElementChild;
				const grounds: string[] = [];
				for (let at = inner; at !== mark; at = at.parentElement as Element)
					grounds.push(getComputedStyle(at).backgroundColor);
				return {
					color: getComputedStyle(inner).color,
					grounds: [...new Set(grounds)],
				};
			});
	await expect.poll(look).toEqual({
		color: "rgb(17, 17, 17)",
		grounds: ["rgba(0, 0, 0, 0)"],
	});
});
