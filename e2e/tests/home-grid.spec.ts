import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The customisable grid: edit mode (drag, resize, hide, reset), the layout kept on the server per width class, the medium layout
// of a narrower window, and the long press on a phone.

// Editing tiles wiggle unless the user asks for less motion, and a moving element is never "stable" for a click.
test.use({ reducedMotion: "reduce" });

const frameOf = (page: Page) => appFrame(page, "home");
const tile = (page: Page, name: string): Locator =>
	frameOf(page).getByRole("region", { name, exact: true });
const grid = (page: Page) => frameOf(page).locator(".hm-grid");

/** Opens the Overview, maximised on the desktop so the window is wide enough for 4 columns. */
async function openHome(page: Page, isMobile: boolean) {
	await gotoApp(page, "/home");
	await expect(tile(page, "CPU")).toBeVisible();
	if (isMobile) return;
	// after a reload the window keeps its size, so it may be maximised already
	const maximize = page
		.getByRole("region", { name: "Overview", exact: true })
		.and(page.locator("section.wm-win"))
		.getByRole("button", { name: "Maximize" });
	if (await maximize.count()) await maximize.click();
	await expect(grid(page)).toHaveAttribute("data-columns", "4");
}

const box = async (locator: Locator) => {
	const b = await locator.boundingBox();
	if (!b) throw new Error("not on screen");
	return b;
};

/** Edit in the title bar (desktop) or the screen bar (phone), whichever the project has. */
async function startEditing(page: Page) {
	await page.getByRole("button", { name: "Edit", exact: true }).first().click();
	await expect(
		frameOf(page).getByRole("region", { name: "Edit Overview" }),
	).toBeVisible();
}

async function finishEditing(page: Page) {
	await frameOf(page)
		.getByRole("region", { name: "Edit Overview" })
		.getByRole("button", { name: "Done" })
		.click();
	await expect(
		frameOf(page).getByRole("region", { name: "Edit Overview" }),
	).toHaveCount(0);
}

test("desktop: drag a tile to another place, resize it from its corner, hide one, and the layout is still there after a reload", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(isMobile, "desktop project: pointer drag");
	await firstRunSetup(page, server);
	await openHome(page, false);

	await startEditing(page);
	const cpuBefore = await box(tile(page, "CPU"));
	const networkBefore = await box(tile(page, "Network"));

	// drag CPU by its handle to where Network is
	const handle = await box(
		tile(page, "CPU").getByRole("button", { name: "Move CPU" }),
	);
	const from = {
		x: handle.x + handle.width / 2,
		y: handle.y + handle.height / 2,
	};
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(from.x + (networkBefore.x - cpuBefore.x) / 2, from.y, {
		steps: 8,
	});
	await page.mouse.move(from.x + (networkBefore.x - cpuBefore.x), from.y, {
		steps: 8,
	});
	await page.mouse.up();
	await expect
		.poll(async () => Math.round((await box(tile(page, "CPU"))).x))
		.toBe(Math.round(networkBefore.x));

	// resize Memory: its corner one column to the right makes it 2 x 1, and Disk I/O beside it makes room
	await expect(tile(page, "Memory")).toHaveAttribute("data-size", "1x1");
	const memory = await box(tile(page, "Memory"));
	const column = (await box(tile(page, "Disk I/O"))).x - memory.x;
	const corner = await box(tile(page, "Memory").locator(".hm-rz"));
	const start = {
		x: corner.x + corner.width - 6,
		y: corner.y + corner.height - 6,
	};
	await page.mouse.move(start.x, start.y);
	await page.mouse.down();
	await page.mouse.move(start.x + column / 2, start.y, { steps: 6 });
	await page.mouse.move(start.x + column, start.y, { steps: 6 });
	await page.mouse.up();
	await expect(tile(page, "Memory")).toHaveAttribute("data-size", "2x1");

	// hide Memory
	await tile(page, "Memory")
		.getByRole("button", { name: "Hide Memory" })
		.click();
	await expect(tile(page, "Memory")).toHaveCount(0);
	await finishEditing(page);

	// the server keeps it: a reload comes back with the same layout
	const cpuAfter = await box(tile(page, "CPU"));
	await page.reload();
	await openHome(page, false);
	await expect(tile(page, "Memory")).toHaveCount(0);
	await expect
		.poll(async () => Math.round((await box(tile(page, "CPU"))).x))
		.toBe(Math.round(cpuAfter.x));
});

test("desktop: a tile can be dragged down onto the tile below (they swap), and ArrowDown moves one down", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(isMobile, "desktop project: pointer drag");
	await firstRunSetup(page, server);
	await openHome(page, false);
	await startEditing(page);

	const networkBefore = await box(tile(page, "Network"));
	const reachBefore = await box(tile(page, "Reachability"));
	expect(reachBefore.y).toBeGreaterThan(networkBefore.y);

	const handle = await box(
		tile(page, "Network").getByRole("button", { name: "Move Network" }),
	);
	const from = {
		x: handle.x + handle.width / 2,
		y: handle.y + handle.height / 2,
	};
	const down = reachBefore.y - networkBefore.y;
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(from.x, from.y + down / 2, { steps: 8 });
	await page.mouse.move(from.x, from.y + down, { steps: 8 });
	await page.mouse.up();
	await expect
		.poll(async () => Math.round((await box(tile(page, "Network"))).y))
		.toBe(Math.round(reachBefore.y));
	await expect
		.poll(async () => Math.round((await box(tile(page, "Reachability"))).y))
		.toBe(Math.round(networkBefore.y));

	// the keyboard: ArrowDown on the CPU grip puts CPU where Machines was
	const machines = await box(tile(page, "Machines"));
	await tile(page, "CPU").getByRole("button", { name: "Move CPU" }).focus();
	await page.keyboard.press("ArrowDown");
	await expect
		.poll(async () => Math.round((await box(tile(page, "CPU"))).y))
		.toBe(Math.round(machines.y));
});

test("desktop: Reset layout brings the dashboard back, and only for this width class", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(isMobile, "desktop project");
	await firstRunSetup(page, server);
	await openHome(page, false);
	await startEditing(page);
	await tile(page, "Memory")
		.getByRole("button", { name: "Hide Memory" })
		.click();
	await tile(page, "Network")
		.getByRole("button", { name: "Hide Network" })
		.click();
	await finishEditing(page);
	await expect(tile(page, "Memory")).toHaveCount(0);

	// a narrower window is the medium class: it still has the default layout
	await page.setViewportSize({ width: 900, height: 900 });
	await page.reload();
	await gotoApp(page, "/home");
	await expect(grid(page)).toHaveAttribute("data-class", "medium");
	await expect(grid(page)).toHaveAttribute("data-columns", "3");
	await expect(tile(page, "Memory")).toBeVisible();
	await expect(tile(page, "Network")).toBeVisible();

	// back to the wide window: the edited layout is still there; Reset layout restores the dashboard
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.reload();
	await openHome(page, false);
	await expect(tile(page, "Memory")).toHaveCount(0);
	await startEditing(page);
	await frameOf(page).getByRole("button", { name: "Reset layout" }).click();
	await expect(tile(page, "Memory")).toBeVisible();
	await expect(tile(page, "Network")).toBeVisible();
	await finishEditing(page);
	await page.reload();
	await openHome(page, false);
	await expect(tile(page, "Memory")).toBeVisible();
});

test("a window of 760 px uses the medium layout, and a hidden tile can be added back from Add tile", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(isMobile, "desktop project");
	await page.setViewportSize({ width: 900, height: 900 });
	await firstRunSetup(page, server);
	await gotoApp(page, "/home");
	await expect(tile(page, "CPU")).toBeVisible();
	await page
		.getByRole("region", { name: "Overview", exact: true })
		.and(page.locator("section.wm-win"))
		.getByRole("button", { name: "Maximize" })
		.click();
	await expect(grid(page)).toHaveAttribute("data-class", "medium");
	await expect(grid(page)).toHaveAttribute("data-columns", "3");
	await startEditing(page);
	await tile(page, "Memory")
		.getByRole("button", { name: "Hide Memory" })
		.click();
	await frameOf(page).getByRole("button", { name: "Add tile" }).click();
	const sheet = page.getByRole("dialog", { name: "Add tile" });
	// the gallery lists every tile, the hidden base tile among them, with a chip per size
	await sheet
		.getByRole("button", { name: "Add Memory, Small (1 × 1)" })
		.click();
	await expect(tile(page, "Memory")).toBeVisible();
	await finishEditing(page);
});

test("phone: a long press on a tile starts editing, a tile can be hidden there, and the layout is kept", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "phone project: long press");
	await firstRunSetup(page, server);
	await openHome(page, true);
	await expect(grid(page)).toHaveAttribute("data-class", "phone");

	// a short touch does not edit
	const cpu = tile(page, "CPU");
	await cpu.dispatchEvent("pointerdown", {
		pointerType: "touch",
		isPrimary: true,
		clientX: 40,
		clientY: 400,
	});
	await page.waitForTimeout(150);
	await cpu.dispatchEvent("pointerup", {
		pointerType: "touch",
		isPrimary: true,
	});
	await page.waitForTimeout(600);
	await expect(
		frameOf(page).getByRole("region", { name: "Edit Overview" }),
	).toHaveCount(0);

	// a long one does
	const at = await box(cpu);
	await cpu.dispatchEvent("pointerdown", {
		pointerType: "touch",
		isPrimary: true,
		clientX: at.x + 20,
		clientY: at.y + 40,
	});
	await expect(
		frameOf(page).getByRole("region", { name: "Edit Overview" }),
	).toBeVisible({ timeout: 3000 });
	await cpu.dispatchEvent("pointerup", {
		pointerType: "touch",
		isPrimary: true,
	});

	await tile(page, "Network")
		.getByRole("button", { name: "Hide Network" })
		.click();
	await expect(tile(page, "Network")).toHaveCount(0);
	// the size menu is how a phone resizes
	await tile(page, "Memory")
		.getByRole("button", { name: "Size of Memory" })
		.click();
	await page.getByRole("button", { name: /Wide/ }).click();
	await expect(tile(page, "Memory")).toHaveAttribute("data-size", "2x1");
	await finishEditing(page);

	await page.reload();
	await openHome(page, true);
	await expect(tile(page, "Network")).toHaveCount(0);
	await expect(tile(page, "Memory")).toHaveAttribute("data-size", "2x1");
});
