import type { Page } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The calendar of a Notes database on the mock host. The case "on the phone" runs in the phone project, the other in the
// desktop one.

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

/** A new database with a calendar by a new date column and one entry on today. */
async function calendar(page: Page, server: MockServer) {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await page.getByRole("button", { name: "More kinds of page" }).click();
	await page
		.getByRole("menuitem", { name: "New database" })
		.or(page.getByRole("button", { name: "New database", exact: true }))
		.click();
	const dialog = page.getByRole("dialog", { name: "New database" });
	await dialog.getByLabel("Name").fill("House jobs");
	await dialog.getByRole("button", { name: /^Empty/ }).click();
	await page.getByRole("button", { name: "Add a view" }).click();
	await page
		.getByRole("menuitem", { name: "Calendar" })
		.or(page.getByRole("button", { name: "Calendar", exact: true }))
		.click();
	await page.getByRole("button", { name: "Add a “Date” column" }).click();
	await page.locator("[data-cal-new]").click();
	const panel = page.getByRole("dialog", { name: "Entry in House jobs" });
	await expect(panel).toBeVisible();
	await panel.getByRole("button", { name: "Close" }).click();
	await expect(panel).toHaveCount(0);
}

const chip = (page: Page) =>
	page.getByRole("button", { name: "Open New entry" });

/** The day a chip starts in: the cell under its left end. */
const dayOf = (page: Page) =>
	chip(page).evaluate((element) => {
		const box = element.getBoundingClientRect();
		for (const cell of element.parentElement?.querySelectorAll<HTMLElement>(
			"[data-day]",
		) ?? []) {
			const at = cell.getBoundingClientRect();
			if (box.left >= at.left - 1 && box.left < at.right - 1)
				return cell.dataset.day;
		}
		return undefined;
	});

/** A database opens at its first view; the calendar is the second one here. */
const toCalendar = (page: Page) =>
	page.getByRole("tab", { name: "Calendar" }).click();

test.describe("Notes calendar", () => {
	test("an entry is dragged to another day, stays there, and is moved by menu and undone", async ({
		page,
		context,
		server,
	}) => {
		await calendar(page, server);
		await expect(chip(page)).toBeVisible();
		const today = await dayOf(page);
		const days = await page
			.locator(".db-cal-day:not(.is-out)")
			.evaluateAll((cells) => cells.map((c) => (c as HTMLElement).dataset.day));
		const [first, second] = days.filter((d) => d !== today) as string[];
		const other = await context.newPage();
		await other.goto(page.url());
		await toCalendar(other);
		await expect(chip(other)).toBeVisible();

		await chip(page).hover();
		await page.mouse.down();
		const box = await page.locator(`[data-day="${first}"]`).boundingBox();
		if (!box) throw new Error("no day");
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
			steps: 8,
		});
		await page.mouse.up();
		await expect.poll(() => dayOf(page)).toBe(first);
		await expect.poll(() => dayOf(other)).toBe(first);
		await page.reload();
		await toCalendar(page);
		await expect.poll(() => dayOf(page)).toBe(first);
		// The drag opened nothing.
		await expect(page.getByRole("dialog")).toHaveCount(0);

		await chip(page).click({ button: "right" });
		await page.getByRole("button", { name: "Move to…" }).click();
		const number = Number(second?.slice(8));
		await page
			.getByRole("dialog", { name: "Move New entry" })
			.getByRole("button", { name: new RegExp(`^${number} `) })
			.first()
			.click();
		await expect.poll(() => dayOf(page)).toBe(second);
		await page.keyboard.press("Control+z");
		await expect.poll(() => dayOf(page)).toBe(first);

		await page.getByRole("button", { name: "Week", exact: true }).click();
		await expect(page.locator("[data-day]")).toHaveCount(7);
		await page.reload();
		await toCalendar(page);
		await expect(page.locator("[data-day]")).toHaveCount(7);
	});

	test("on the phone the month has dots and the list of a day, and Move to moves", async ({
		page,
		server,
	}) => {
		await calendar(page, server);
		await expect(chip(page)).toBeVisible();
		const chosen = page.locator('.db-cal-dot[aria-pressed="true"]');
		await expect(chosen).toHaveAccessibleName(/, 1 entry$/);
		// The number of today stands in the middle of its pill.
		const off = await page
			.locator(".db-cal-dot.is-today i")
			.evaluate((pill) => {
				const text = document.createRange();
				text.selectNodeContents(pill);
				const box = pill.getBoundingClientRect();
				const drawn = text.getBoundingClientRect();
				return Math.abs(drawn.left - box.left - (box.right - drawn.right));
			});
		expect(off).toBeLessThan(1.5);
		const today = await chosen.getAttribute("data-day");
		const next = Number(today?.slice(8)) === 1 ? 2 : 1;
		await page.getByRole("button", { name: "Move New entry to…" }).click();
		await page
			.getByRole("dialog", { name: "Move New entry" })
			.getByRole("button", { name: new RegExp(`^${next} `) })
			.first()
			.click();
		await expect(chip(page)).toHaveCount(0);
		const target = `${today?.slice(0, 8)}${String(next).padStart(2, "0")}`;
		await page.locator(`.db-cal-dot[data-day="${target}"]`).click();
		await expect(chip(page)).toBeVisible();
		await page.getByRole("button", { name: "Week", exact: true }).click();
		await expect(page.locator(".db-cal-dot")).toHaveCount(0);
	});
});
