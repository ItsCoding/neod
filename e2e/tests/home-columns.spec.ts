import type { Locator, Page } from "@playwright/test";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Overview's 12 column grid: any width from a tile's smallest, by its corner and by the keys. A phone keeps its sizes.

// Editing tiles wiggle unless the user asks for less motion, and a moving element is never "stable" for a click.
test.use({ reducedMotion: "reduce" });

const frameOf = (page: Page) => appFrame(page, "home");
const tile = (page: Page, name: string): Locator =>
	frameOf(page).getByRole("region", { name, exact: true });
const grid = (page: Page) => frameOf(page).locator(".hm-grid");

async function openHome(page: Page, isMobile: boolean) {
	await gotoApp(page, "/home");
	await expect(tile(page, "CPU")).toBeVisible();
	if (isMobile) return;
	const maximize = page
		.getByRole("region", { name: "Overview", exact: true })
		.and(page.locator("section.wm-win"))
		.getByRole("button", { name: "Maximize" });
	if (await maximize.count()) await maximize.click();
	await expect(grid(page)).toHaveAttribute("data-columns", "12");
}

const box = async (locator: Locator) => {
	const b = await locator.boundingBox();
	if (!b) throw new Error("not on screen");
	return b;
};

async function startEditing(page: Page) {
	await page.getByRole("button", { name: "Edit", exact: true }).first().click();
	await expect(
		frameOf(page).getByRole("region", { name: "Edit Overview" }),
	).toBeVisible();
}

test("desktop: a tile takes any width from its smallest, by the corner and by the keys, and keeps it", async ({
	page,
	server,
	isMobile,
}, info) => {
	test.skip(isMobile, "desktop project: free sizes");
	await firstRunSetup(page, server);
	await openHome(page, false);
	await startEditing(page);

	const line = frameOf(page).locator(".hm-sizeline");
	await expect(line).toHaveText(
		"Choose a corner to start: drag it, or press the arrow keys.",
	);
	await expect(
		tile(page, "CPU").getByRole("button", { name: "Size of CPU" }),
	).toHaveCount(0);

	// one column and its gap
	const column = ((await box(grid(page))).width + 12) / 12;
	const corner = tile(page, "CPU").getByRole("button", { name: "Resize CPU" });
	const start = await box(corner);
	const from = {
		x: start.x + start.width / 2,
		y: start.y + start.height / 2,
	};
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(from.x - column * 2, from.y, { steps: 8 });
	await page.mouse.up();
	await expect(tile(page, "CPU")).toHaveAttribute("data-size", "2x1");
	await expect(line).toHaveText(
		"CPU: 2 of 12 columns wide, 1 row high. This is its smallest width.",
	);
	await expect
		.poll(async () => Math.round((await box(tile(page, "CPU"))).width))
		.toBe(Math.round(column * 2 - 12));
	await page.screenshot({ path: info.outputPath("smallest.png") });

	// the corner kept the focus: the arrows go on from here
	for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowRight");
	await expect(tile(page, "CPU")).toHaveAttribute("data-size", "5x1");
	await expect(line).toHaveText("CPU: 5 of 12 columns wide, 1 row high.");
	await page.screenshot({ path: info.outputPath("five-wide.png") });

	await frameOf(page)
		.getByRole("region", { name: "Edit Overview" })
		.getByRole("button", { name: "Done" })
		.click();
	await page.reload();
	await openHome(page, false);
	await expect(tile(page, "CPU")).toHaveAttribute("data-size", "5x1");
});

/** Whether the edit buttons lie over a letter of the tile's name, or cut it off. */
const nameCovered = (locator: Locator) =>
	locator.evaluate((el) => {
		const edit = el.querySelector(".hm-edit")?.getBoundingClientRect();
		const name = el.querySelector(".hm-th > span");
		if (!edit || !name) return "no head";
		const range = document.createRange();
		range.selectNodeContents(name);
		const under = [...range.getClientRects()].some(
			(r) =>
				r.width > 0 &&
				r.left < edit.right &&
				r.right > edit.left &&
				r.top < edit.bottom &&
				r.bottom > edit.top,
		);
		return under || name.scrollWidth > name.clientWidth
			? "covered"
			: "readable";
	});

test("desktop: the name of a tile two columns wide stays readable while editing", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(isMobile, "desktop project: free sizes");
	await firstRunSetup(page, server);
	// just wide enough for each column count: here two columns are at their narrowest
	for (const [width, columns] of [
		[1150, "12"],
		[830, "9"],
	] as const) {
		await page.setViewportSize({ width, height: 900 });
		await openHome(page, true);
		const maximize = page
			.getByRole("region", { name: "Overview", exact: true })
			.and(page.locator("section.wm-win"))
			.getByRole("button", { name: "Maximize" });
		if (await maximize.count()) await maximize.click();
		await expect(grid(page)).toHaveAttribute("data-columns", columns);
		await startEditing(page);
		// the longest name among the tiles that go down to two columns
		await frameOf(page).getByRole("button", { name: "Add tile" }).click();
		const panel = page.getByRole("complementary", { name: "Add tile" });
		await panel.getByRole("button", { name: "Add Clock and uptime" }).click();
		const clock = tile(page, "Clock and uptime").last();
		await clock
			.getByRole("button", { name: "Resize Clock and uptime" })
			.focus();
		await page.keyboard.press("ArrowLeft");
		await expect(clock).toHaveAttribute("data-size", "2x1");
		// beside the panel the grid, and with it the tile, is at its narrowest
		await expect.poll(() => nameCovered(clock)).toBe("readable");
		await panel.getByRole("button", { name: "Close" }).click();
		await expect.poll(() => nameCovered(clock)).toBe("readable");
		await clock.getByRole("button", { name: "Hide Clock and uptime" }).click();
		await frameOf(page)
			.getByRole("region", { name: "Edit Overview" })
			.getByRole("button", { name: "Done" })
			.click();
	}
});

test("desktop: the Add tile panel adds by drag and by Enter and leaves the columns alone", async ({
	page,
	server,
	isMobile,
}, info) => {
	test.skip(isMobile, "desktop project: the panel");
	await firstRunSetup(page, server);
	await openHome(page, false);
	await startEditing(page);
	const add = frameOf(page)
		.getByRole("region", { name: "Edit Overview" })
		.getByRole("button", { name: "Add tile" });
	const wide = (await box(grid(page))).width;
	await add.click();
	const panel = page.getByRole("complementary", { name: "Add tile" });
	await expect(panel).toBeVisible();
	await expect(panel.getByRole("searchbox")).toBeFocused();
	await expect
		.poll(async () => (await box(grid(page))).width)
		.toBeLessThan(wide - 250);
	await expect(grid(page)).toHaveAttribute("data-columns", "12");
	await page.screenshot({ path: info.outputPath("panel.png") });

	// a card is dragged onto the tile in the second row: it takes that cell and the others make room
	const card = panel.getByRole("button", { name: "Add Clock and uptime" });
	await card.scrollIntoViewIfNeeded();
	const other = tile(page, "Reachability");
	const taken = await box(other);
	const from = await box(card);
	// let go on the Dock, under the window: that is not on the grid, though the grid's next row would reach there
	await page.mouse.move(from.x + 40, from.y + from.height / 2);
	await page.mouse.down();
	await page.mouse.move(taken.x + 20, 885, { steps: 10 });
	await expect(grid(page).locator(".hm-ghost")).toHaveCount(0);
	await page.mouse.up();
	await expect(tile(page, "Clock and uptime")).toHaveCount(0);
	await page.mouse.move(from.x + 40, from.y + from.height / 2);
	await page.mouse.down();
	await page.mouse.move(taken.x + 20, taken.y + 20, { steps: 10 });
	await expect(grid(page).locator(".hm-ghost")).toBeVisible();
	await page.screenshot({ path: info.outputPath("panel-dragging.png") });
	await page.mouse.up();
	const clock = tile(page, "Clock and uptime");
	await expect(clock).toHaveAttribute("data-size", "3x1");
	await expect
		.poll(async () => {
			const now = await box(clock);
			return [Math.round(now.x), Math.round(now.y)];
		})
		.toEqual([Math.round(taken.x), Math.round(taken.y)]);
	await expect.poll(async () => (await box(other)).y).toBeGreaterThan(taken.y);

	// Enter takes the first free place, scrolls to it, and the focus stays on the card
	await panel.getByRole("button", { name: "Add System info" }).press("Enter");
	await expect(tile(page, "System info")).toBeInViewport();
	await expect(
		panel.getByRole("button", {
			name: "Add System info, already on the Overview",
		}),
	).toBeFocused();
	await expect(panel.getByText("Add tile", { exact: true })).toBeInViewport();
	await page.screenshot({ path: info.outputPath("panel-added.png") });

	await page.keyboard.press("Escape");
	await expect(panel).toHaveCount(0);
	await expect(add).toBeFocused();
	await frameOf(page)
		.getByRole("region", { name: "Edit Overview" })
		.getByRole("button", { name: "Done" })
		.click();
	// Done leaves edit mode once the change is saved
	await expect(
		frameOf(page).getByRole("region", { name: "Edit Overview" }),
	).toHaveCount(0);
	await page.reload();
	await openHome(page, false);
	await expect(tile(page, "Clock and uptime")).toBeVisible();
	await expect(tile(page, "System info")).toBeVisible();
});

test("phone: a tap in the Add tile sheet adds the tile and closes it", async ({
	page,
	server,
	isMobile,
}, info) => {
	test.skip(!isMobile, "phone project: the sheet");
	await firstRunSetup(page, server);
	await openHome(page, true);
	await startEditing(page);
	await frameOf(page)
		.getByRole("region", { name: "Edit Overview" })
		.getByRole("button", { name: "Add tile" })
		.tap();
	const sheet = page.getByRole("dialog", { name: "Add tile" });
	await expect(sheet).toBeVisible();
	// no keyboard over the list until the owner asks for the search
	await expect(sheet.getByRole("searchbox")).not.toBeFocused();
	// the close button stands on the title's line (polled: the sheet slides in)
	await expect
		.poll(async () => {
			const title = await box(sheet.getByRole("heading", { level: 2 }));
			const close = await box(sheet.getByRole("button", { name: "Close" }));
			return Math.abs(
				title.y + title.height / 2 - (close.y + close.height / 2),
			);
		})
		.toBeLessThanOrEqual(1.5);
	await page.screenshot({ path: info.outputPath("phone-sheet.png") });
	await sheet.getByRole("button", { name: "Add Clock and uptime" }).tap();
	await expect(sheet).toHaveCount(0);
	await expect(tile(page, "Clock and uptime")).toBeInViewport();
	await expect(page.getByText("Clock and uptime added").first()).toBeVisible();
	// a phone's tiles are narrow too: the buttons lie over no name
	for (const name of ["Clock and uptime", "Reachability", "Disk I/O"])
		await expect.poll(() => nameCovered(tile(page, name))).toBe("readable");
	await page.screenshot({ path: info.outputPath("phone-added.png") });
});

test("phone: the corner opens the sizes with a tap and resizes with a drag", async ({
	page,
	server,
	isMobile,
}, info) => {
	test.skip(!isMobile, "phone project");
	await firstRunSetup(page, server);
	await openHome(page, true);
	// a phone's tiles are as narrow as two columns of a wide window, but keep all they show
	await expect(tile(page, "Memory").locator(".hm-th em").first()).toBeVisible();
	await startEditing(page);
	await expect(grid(page)).toHaveAttribute("data-columns", "2");
	await expect(frameOf(page).locator(".hm-sizeline")).toHaveCount(0);
	await expect(
		tile(page, "CPU").getByRole("button", { name: "Resize CPU" }),
	).toHaveCount(0);
	// handle and hide only: a third button would cover the name
	await expect(tile(page, "CPU").locator(".hm-edit button")).toHaveCount(2);
	const corner = tile(page, "CPU").getByRole("button", { name: "Size of CPU" });
	const area = await box(corner);
	expect(Math.min(area.width, area.height)).toBeGreaterThanOrEqual(40);
	await page.screenshot({ path: info.outputPath("phone-edit.png") });

	// a drag by one tile makes it twice as wide, and opens nothing
	const column =
		(await box(tile(page, "Memory"))).x - (await box(tile(page, "CPU"))).x;
	const from = { x: area.x + area.width - 8, y: area.y + area.height - 8 };
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(from.x + column, from.y, { steps: 8 });
	await page.mouse.up();
	await expect(tile(page, "CPU")).toHaveAttribute("data-size", "2x1");
	await expect(page.getByRole("dialog")).toHaveCount(0);

	// a tap opens the sizes
	await tile(page, "CPU").getByRole("button", { name: "Size of CPU" }).tap();
	const sizes = page.getByRole("dialog", { name: "Size of CPU" });
	await sizes.getByRole("button", { name: /Small/ }).click();
	await expect(tile(page, "CPU")).toHaveAttribute("data-size", "1x1");
});

test("Needs attention with nothing open is one line, and its buttons lie beside each other", async ({
	page,
	server,
	isMobile,
}, info) => {
	await firstRunSetup(page, server);
	await openHome(page, isMobile);
	const attention = tile(page, "Needs attention");
	await expect(attention.getByText("Nothing needs attention")).toBeVisible();
	await expect.poll(async () => (await box(attention)).height).toBe(44);
	// the tiles under it move up by what the line leaves
	expect((await box(tile(page, "CPU"))).y - (await box(attention)).y).toBe(56);
	await page.screenshot({ path: info.outputPath("attention-line.png") });

	await startEditing(page);
	const corner = attention.getByRole("button", {
		name: isMobile ? "Size of Needs attention" : "Resize Needs attention",
	});
	const hide = attention.getByRole("button", { name: "Hide Needs attention" });
	const at = await box(corner);
	const button = await box(hide);
	expect(at.x + at.width).toBeLessThanOrEqual(button.x);
	// the box of the two buttons is whole inside the line
	const line = await box(attention);
	const group = await box(attention.locator(".hm-edit"));
	expect(group.y).toBeGreaterThanOrEqual(line.y);
	expect(group.y + group.height).toBeLessThanOrEqual(line.y + line.height);
	await page.screenshot({ path: info.outputPath("attention-line-edit.png") });
});

test.describe("with something open", () => {
	// the seeded crash-looping stack
	test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY } });

	test("the rows of Needs attention reach from edge to edge of its tile", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetup(page, server);
		await openHome(page, isMobile);
		const attention = tile(page, "Needs attention");
		const row = attention.getByRole("listitem").first();
		await expect(row).toBeVisible();
		// inside the card's border
		const outer = await box(attention);
		const inner = await box(row);
		expect(inner.x - outer.x).toBeLessThanOrEqual(1.5);
		expect(outer.x + outer.width - (inner.x + inner.width)).toBeLessThanOrEqual(
			1.5,
		);
	});

	test("desktop: with the tile hidden, the menu bar opens the list itself", async ({
		page,
		server,
		isMobile,
	}, info) => {
		test.skip(isMobile, "desktop project: the menu bar");
		await firstRunSetup(page, server);
		await openHome(page, false);
		const bar = page.locator(".wm-menubar");
		const counter = bar.getByRole("button", { name: /needs? attention$/ });
		await counter.click();
		const open = page.getByRole("menuitem", { name: "Open the list" });
		await expect(
			page.getByRole("menuitem", { name: "Open Overview" }),
		).toBeVisible();
		await expect(open).toHaveCount(0);
		await page.keyboard.press("Escape");

		await startEditing(page);
		await tile(page, "Needs attention")
			.getByRole("button", { name: "Hide Needs attention" })
			.click();
		await frameOf(page)
			.getByRole("region", { name: "Edit Overview" })
			.getByRole("button", { name: "Done" })
			.click();

		await counter.click();
		await open.click();
		const list = page.getByRole("dialog", { name: "Needs attention" });
		await expect(list.getByRole("listitem").first()).toBeVisible();
		await page.screenshot({ path: info.outputPath("attention-list.png") });
		await list
			.getByRole("link", { name: /^Open / })
			.first()
			.click();
		await expect(list).toHaveCount(0);
		await expect(appFrame(page, "docker")).toBeVisible();
		// the pointer works again after the dialog that a menu opened
		await counter.click();
		await expect(open).toBeVisible();
	});

	test("phone: a hidden Needs attention tile leaves a counter beside Edit that opens the list", async ({
		page,
		server,
		isMobile,
	}, info) => {
		test.skip(
			!isMobile,
			"phone project: a window has the counter of the menu bar",
		);
		await firstRunSetup(page, server);
		await openHome(page, true);
		const attention = tile(page, "Needs attention");
		await expect(attention.getByRole("listitem").first()).toBeVisible();
		const counter = page.getByRole("button", { name: /needs? attention$/ });
		await expect(counter).toHaveCount(0);

		await startEditing(page);
		await attention.getByRole("button", { name: "Hide Needs attention" }).tap();
		await frameOf(page)
			.getByRole("region", { name: "Edit Overview" })
			.getByRole("button", { name: "Done" })
			.click();
		await expect(attention).toHaveCount(0);
		await expect(counter).toBeVisible();
		await page.screenshot({ path: info.outputPath("attention-counter.png") });

		await counter.tap();
		const sheet = page.getByRole("dialog", { name: "Needs attention" });
		await expect(sheet.getByRole("link").first()).toBeVisible();
		await page.screenshot({ path: info.outputPath("attention-sheet.png") });
		await sheet.getByRole("link").first().tap();
		await expect(sheet).toHaveCount(0);
		await expect(appFrame(page, "docker")).toBeVisible();
	});
});
