import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Several Files windows, split view and drag between them, on the mock host: its root is a folder of the test
// (`server.filesDir`), seeded with README.md, notes/todo.txt, projects/demo/main.py, .profile and a link. Desktop only: the
// phone has one Files and no panes.

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

test.beforeEach(({ isMobile }) => {
	test.skip(Boolean(isMobile), "windows and panes are the desktop's");
});

const filesWindows = (page: Page) =>
	page
		.locator("section.wm-win")
		.filter({ has: page.locator('[data-app-frame="files"]') });
const row = (scope: Locator, name: string) =>
	scope.getByRole("row", { name, exact: true });
/** The list of a pane (a Files window has one, or two when it is split). */
const panes = (scope: Locator) =>
	scope.getByRole("region", { name: /^Files(, (left|right) pane)?$/ });

/** Opens another Files window the way the launcher does (Ctrl/Cmd+K, type, Enter). */
async function launchFiles(page: Page) {
	await page.keyboard.press("ControlOrMeta+k");
	await page.getByRole("combobox", { name: /Search apps/ }).fill("files");
	await page.keyboard.press("Enter");
}

/**
 * Drags `from` onto the empty part of `onto` (the list below its rows), with Alt held when `alt` says so: the browser's own
 * drag and drop, with the mouse, so the real dragstart, dragover and drop events run.
 */
async function drag(
	page: Page,
	from: Locator,
	onto: Locator,
	{ alt = false } = {},
) {
	const box = await onto.boundingBox();
	if (!box) throw new Error("the target has no box");
	const at = { x: box.width / 2, y: box.height - 24 };
	if (alt) await page.keyboard.down("Alt");
	await from.hover();
	await page.mouse.down();
	await onto.hover({ position: at });
	await onto.hover({ position: { x: at.x + 2, y: at.y } });
	await page.mouse.up();
	if (alt) await page.keyboard.up("Alt");
}

test("two Files windows: a row dragged from one into the other moves, with Alt it copies, and a reload brings both back", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/files");
	await launchFiles(page);
	await expect(filesWindows(page)).toHaveCount(2);

	// Side by side: the newest window (in front) takes the right half, the first one the left.
	await page.keyboard.press("Alt+Shift+ArrowRight");
	// The other window is offered for the free half; Escape, the second window is placed by hand.
	const offer = page.getByRole("dialog", { name: /^Choose a window/ });
	await expect(offer).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(offer).toHaveCount(0);
	await filesWindows(page)
		.first()
		.getByRole("toolbar", { name: /window controls/ })
		.click({ position: { x: 300, y: 10 } });
	await page.keyboard.press("Alt+Shift+ArrowLeft");
	const left = filesWindows(page).first();
	const right = filesWindows(page).last();
	await expect(row(left, "README.md")).toBeVisible();
	await expect(row(right, "README.md")).toBeVisible();

	// The second window goes into notes; the first stays at the home folder.
	await row(right, "notes").dblclick();
	await expect(row(right, "todo.txt")).toBeVisible();
	await expect(row(right, "README.md")).toBeHidden();

	// Move: README.md leaves the first window's list and arrives in the second's.
	await drag(page, row(left, "README.md"), panes(right));
	await expect(row(right, "README.md")).toBeVisible();
	await expect(row(left, "README.md")).toBeHidden();
	expect(existsSync(join(server.filesDir, "README.md"))).toBe(false);
	expect(existsSync(join(server.filesDir, "notes", "README.md"))).toBe(true);

	// Copy (Alt held): todo.txt stays in the second window and appears in the first.
	await drag(page, row(right, "todo.txt"), panes(left), { alt: true });
	await expect(row(left, "todo.txt")).toBeVisible();
	await expect(row(right, "todo.txt")).toBeVisible();
	expect(existsSync(join(server.filesDir, "todo.txt"))).toBe(true);
	expect(existsSync(join(server.filesDir, "notes", "todo.txt"))).toBe(true);

	// A reload brings both windows back, each in its own folder.
	await page.reload();
	await expect(filesWindows(page)).toHaveCount(2);
	await expect(row(filesWindows(page).first(), "todo.txt")).toBeVisible();
	await expect(row(filesWindows(page).first(), "notes")).toBeVisible();
	await expect(row(filesWindows(page).last(), "README.md")).toBeVisible();
	await expect(row(filesWindows(page).last(), "notes")).toBeHidden();
});

test("a split Files window: a row dragged from one pane to the other moves, and a reload keeps the split", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/files");
	const win = filesWindows(page).first();
	await expect(row(win, "README.md")).toBeVisible();

	await win.getByRole("button", { name: "Split" }).click();
	await expect(panes(win)).toHaveCount(2);
	await expect(win.getByRole("button", { name: "Split" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	const first = panes(win).first();
	const second = panes(win).last();
	await expect(row(second, "README.md")).toBeVisible();

	// The second pane goes into notes.
	await row(second, "notes").dblclick();
	await expect(row(second, "todo.txt")).toBeVisible();
	await expect(row(first, "todo.txt")).toBeHidden();

	await drag(page, row(first, "README.md"), second);
	await expect(row(second, "README.md")).toBeVisible();
	await expect(row(first, "README.md")).toBeHidden();
	expect(existsSync(join(server.filesDir, "notes", "README.md"))).toBe(true);

	// Reload: one window, still split, the second pane still in notes.
	await page.reload();
	await expect(filesWindows(page)).toHaveCount(1);
	await expect(panes(filesWindows(page).first())).toHaveCount(2);
	await expect(
		row(panes(filesWindows(page).first()).last(), "todo.txt"),
	).toBeVisible();
	await expect(
		row(panes(filesWindows(page).first()).first(), "notes"),
	).toBeVisible();

	// Ctrl/Cmd+backslash turns the split off again.
	await row(panes(filesWindows(page).first()).first(), "notes").click();
	await page.keyboard.press("ControlOrMeta+Backslash");
	await expect(panes(filesWindows(page).first())).toHaveCount(1);
});
