import type { Page } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The board of a Notes database on the mock host. The case "on the phone" runs in the phone project, the other in the
// desktop one.

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

const lane = (page: Page, name: string) =>
	page.getByRole("region", { name, exact: true });
const card = (page: Page, group: string, title: string) =>
	lane(page, group).getByRole("button", { name: `Open ${title}` });

/** A project board with one card in "Idea"; it opens as a board. */
async function board(page: Page, server: MockServer) {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await page.getByRole("button", { name: "More kinds of page" }).click();
	await page
		.getByRole("menuitem", { name: "New database" })
		.or(page.getByRole("button", { name: "New database", exact: true }))
		.click();
	const dialog = page.getByRole("dialog", { name: "New database" });
	await dialog.getByLabel("Name").fill("House jobs");
	await dialog.getByRole("button", { name: /^Project board/ }).click();
	await page.getByRole("button", { name: "New in Idea" }).click();
	const field = page.getByRole("textbox", { name: "Name of New entry" });
	await field.fill("Paint the hallway");
	await field.press("Enter");
	await expect(field).toHaveCount(0);
	await expect(card(page, "Idea", "Paint the hallway")).toBeVisible();
}

const middle = async (page: Page, group: string) => {
	const box = await lane(page, group).boundingBox();
	if (!box) throw new Error(`no lane ${group}`);
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test.describe("Notes board", () => {
	test("a card is dragged to another group, stays there, and can be moved back by menu and keyboard", async ({
		page,
		context,
		server,
	}) => {
		await board(page, server);
		const other = await context.newPage();
		await other.goto(page.url());
		await expect(card(other, "Idea", "Paint the hallway")).toBeVisible();

		await card(page, "Idea", "Paint the hallway").hover();
		await page.mouse.down();
		const to = await middle(page, "Doing");
		await page.mouse.move(to.x, to.y, { steps: 8 });
		await page.mouse.up();
		await expect(card(page, "Doing", "Paint the hallway")).toBeVisible();
		await expect(card(other, "Doing", "Paint the hallway")).toBeVisible();
		await page.reload();
		await expect(card(page, "Doing", "Paint the hallway")).toBeVisible();

		await page
			.getByRole("button", { name: "Move Paint the hallway to…" })
			.click();
		await page.getByRole("option", { name: "Waiting" }).click();
		await expect(card(page, "Waiting", "Paint the hallway")).toBeFocused();
		await page.keyboard.press("Alt+ArrowRight");
		await expect(card(page, "Done", "Paint the hallway")).toBeFocused();
		await page.keyboard.press("Control+z");
		await expect(card(page, "Waiting", "Paint the hallway")).toBeVisible();
	});

	test("a column takes a card all the way down the board", async ({
		page,
		server,
	}, testInfo) => {
		test.skip(testInfo.project.name === "phone", "dragged with the mouse");
		await board(page, server);
		const scroller = await page.locator(".db-board").boundingBox();
		const column = await lane(page, "Doing").boundingBox();
		if (!scroller || !column) throw new Error("no board");
		const y = scroller.y + scroller.height - 20;
		// Well below the column, which is only as long as its cards.
		expect(y).toBeGreaterThan(column.y + column.height + 40);

		await card(page, "Idea", "Paint the hallway").hover();
		await page.mouse.down();
		await page.mouse.move(column.x + column.width / 2, y, { steps: 8 });
		await expect(lane(page, "Doing")).toHaveClass(/is-over/);
		await page.mouse.up();
		await expect(card(page, "Doing", "Paint the hallway")).toBeVisible();
	});

	test("on the phone a swipe scrolls the groups and a finger that rests takes a card", async ({
		page,
		server,
	}) => {
		await board(page, server);
		const scroller = page.locator(".db-board");
		const sideways = () => scroller.evaluate((e) => e.scrollLeft);
		const touch = await page.context().newCDPSession(page);
		const finger = (type: string, x?: number, y?: number) =>
			touch.send("Input.dispatchTouchEvent", {
				type: type as "touchStart",
				touchPoints: x === undefined ? [] : [{ x, y: y as number }],
			});
		const from = await card(page, "Idea", "Paint the hallway").boundingBox();
		if (!from) throw new Error("no card");
		const x = from.x + from.width / 2;
		const y = from.y + from.height / 2;

		// A swipe over the card goes to the next group and moves nothing.
		await finger("touchStart", x, y);
		for (let step = 1; step <= 10; step++)
			await finger("touchMove", x - step * 14, y);
		await finger("touchEnd");
		await expect.poll(sideways).toBeGreaterThan(100);
		// Once the swipe has come to rest, back to the start.
		await expect
			.poll(async () => {
				await scroller.evaluate((e) => e.scrollTo({ left: 0 }));
				return sideways();
			})
			.toBe(0);
		await expect(card(page, "Idea", "Paint the hallway")).toBeVisible();

		await finger("touchStart", x, y);
		await expect(page.locator(".db-ghost")).toBeVisible();
		// Held at the right edge, the board scrolls by itself until the group is there.
		await finger("touchMove", 380, y + 20);
		await expect
			.poll(async () => (await lane(page, "Planned").boundingBox())?.x)
			.toBeLessThan(150);
		const to = await middle(page, "Planned");
		await finger("touchMove", to.x, to.y);
		await expect(lane(page, "Planned")).toHaveClass(/is-over/);
		await finger("touchEnd");
		await expect(card(page, "Planned", "Paint the hallway")).toBeVisible();
		// Nothing moves the page sideways.
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth,
			),
		).toBeLessThanOrEqual(0);
	});
});
