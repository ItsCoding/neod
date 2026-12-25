import type { Locator, Page } from "@playwright/test";
import {
	expect,
	pinDomTerminalRenderer,
	test,
} from "../fixtures/mock-server.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";
import { bothHalvesTappable } from "../fixtures/view-switch.ts";

// Answering a dialog of Claude Code on a saved server, against the mock host's pretend computer: its Claude Code asks one
// permission dialog a moment after the session was switched on (`packages/host/src/mock/claude-server-approvals.ts`).

test.use({
	serverEnv: { NEO_FEATURES: "home,terminal,terminal.servers,settings" },
});

const dialog = (page: Page, name: string) =>
	page.getByRole("dialog", { name, exact: true });

/** Confirms the critical call whose dialog lists `summary`. */
async function confirm(page: Page, summary: string | RegExp) {
	const confirming = dialog(page, "Confirm it's you");
	await expect(confirming.getByText(summary)).toBeVisible();
	await confirming.getByLabel("Password").fill(PASSWORD);
	await confirming.getByRole("button", { name: "Confirm" }).click();
	await expect(confirming.getByText(summary)).toBeHidden();
}

/** web-02 with neod's own key and "Claude Code" switched on, and a session on it; returns the session's page. */
async function sessionOnServer(
	page: Page,
	address = "192.168.1.50",
): Promise<string> {
	await page.goto("/terminal/servers?add=true");
	const add = dialog(page, "Add a server");
	await add.getByLabel("Name", { exact: true }).fill("web-02");
	await add.getByLabel("Address").fill(address);
	await add.getByLabel("User").fill("user");
	await add.getByRole("button", { name: "Check" }).click();
	await add.getByRole("button", { name: "Trust and continue" }).click();
	await add.getByLabel("Password of user").fill("mock-password");
	await add.getByRole("button", { name: "Set it up" }).click();
	await confirm(page, /^Save the server web-02 /);
	await confirm(page, "Put neod's key on web-02");
	await add.getByRole("button", { name: "Open a session" }).click();
	await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
	const session = new URL(page.url()).pathname;

	const openDetails = async () => {
		await page.goto("/terminal/servers");
		await page
			.locator(".srv-item")
			.getByRole("button", { name: "web-02", exact: true })
			.click();
		return dialog(page, "web-02").getByRole("region", { name: "Claude Code" });
	};
	const section = await openDetails();
	await section.locator(".switch").click();
	await confirm(page, "Install neod's Claude Code plugin on web-02");
	await expect(
		section.getByRole("switch", { name: "Claude Code" }),
	).toBeChecked();
	// a session runs there: neod's listener is up within a moment
	await expect(async () => {
		await expect(
			(await openDetails()).getByText("neod hears from web-02."),
		).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 30_000 });
	return session;
}

/** The chat of the session, with neod answering its dialogs, and the card of the one the mock asks. */
async function waitingCard(page: Page, session: string): Promise<Locator> {
	await page.goto(`${session}?view=chat`);
	await expect(page.getByText("Answer dialogs from neod: off")).toBeVisible({
		timeout: 20_000,
	});
	await page.getByRole("button", { name: "Switch on" }).click();
	await expect(
		page.getByText(/Answer dialogs from neod: on until/),
	).toBeVisible();
	await expect(page.getByText(/cannot reach this/)).toBeHidden();
	const card = page.getByRole("region", { name: "Permission for Bash" });
	await expect(card).toBeVisible({ timeout: 20_000 });
	return card;
}

/** The desktop window from its default 860 x 560 down to 700 x 420, by its corner; on the phone a 360 x 560 screen. */
async function lowWindow(page: Page) {
	if (test.info().project.name !== "desktop") {
		await page.setViewportSize({ width: 360, height: 560 });
		return;
	}
	const win = page.locator(".wm-win", { has: page.locator(".cv-chat") });
	const size = await win.boundingBox();
	const corner = await win.locator(".wm-rz-se").boundingBox();
	if (!size || !corner) throw new Error("no window to resize");
	expect(Math.round(size.width)).toBe(860);
	const x = corner.x + corner.width / 2;
	const y = corner.y + corner.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + 700 - size.width, y + 420 - size.height, {
		steps: 5,
	});
	await page.mouse.up();
}

test.beforeEach(async ({ page, server }) => {
	await pinDomTerminalRenderer(page.context());
	await firstRunSetup(page, server);
});

test("on the phone both halves of the Chat | Terminal switch can be tapped", async ({
	page,
	isMobile,
}) => {
	test.skip(!isMobile, "the phone header is the phone's");
	await page.goto(await sessionOnServer(page));
	await bothHalvesTappable(page);
});

test("a dialog of Claude on a saved server is answered from the chat", async ({
	page,
}) => {
	const card = await waitingCard(page, await sessionOnServer(page));
	await expect(card).toContainText("npm run build", { timeout: 20_000 });
	const note = card.getByText("Asks you to confirm");
	const more = card.getByRole("button", { name: "More below" });
	// The card's buttons and the first line of what is asked are in view without any scrolling, and nothing of the chat lies
	// over what is below it: at the default size of the window or the phone, and in a low one. (`toBeInViewport` does not
	// scroll, and counts what a scrolling box cuts off as out of view.)
	const inView = async () => {
		for (const what of [
			card.getByRole("button", { name: "Allow", exact: true }),
			card.getByRole("button", { name: "Deny" }),
			card.getByRole("button", { name: "Always…" }),
			card.getByText("npm run build", { exact: true }),
			note,
		])
			await expect(what).toBeInViewport({ ratio: 1 });
		await expect
			.poll(() =>
				page.locator(".cv-chat").evaluate((chat) => {
					const end = chat.getBoundingClientRect().bottom;
					return Math.max(
						...[...chat.querySelectorAll(":scope > *, .cv-comp > *")].map(
							(part) => part.getBoundingClientRect().bottom - end,
						),
					);
				}),
			)
			.toBeLessThanOrEqual(0.5);
	};
	// "More below" is there only while something is below: with a short command not at all, or until its end
	const noMoreThanThereIs = async () => {
		const text = card.locator(".cv-approval-body");
		await expect
			.poll(async () => {
				const cut = await text.evaluate(
					(el) => el.scrollHeight > el.clientHeight + 1,
				);
				return cut === (await more.isVisible());
			})
			.toBe(true);
		await text.evaluate((el) => {
			el.scrollTop = el.scrollHeight;
		});
		await expect(more).toBeHidden();
		await text.evaluate((el) => {
			el.scrollTop = 0;
		});
	};
	await inView();
	await noMoreThanThereIs();
	await lowWindow(page);
	await inView();
	await noMoreThanThereIs();
	// what "Always…" offers opens in the card's text, in view, and the buttons stay
	await card.getByRole("button", { name: "Always…" }).click();
	await expect(card.locator(".cv-always-item").first()).toBeInViewport();
	await expect(
		card.getByRole("button", { name: "Allow", exact: true }),
	).toBeInViewport({ ratio: 1 });
	await card.getByRole("button", { name: "Always…" }).click();
	await card.getByRole("button", { name: "Allow", exact: true }).click();
	// a command is confirmed in the chat's own dialog
	await page.getByRole("button", { name: "Confirm", exact: true }).click();
	// the server's verdict goes over a connection neod cannot see to the end of: "sent", not "allowed"
	await expect(card.getByText(/^Allow sent/)).toBeVisible();

	await page.getByRole("button", { name: "Switch off" }).click();
	await expect(page.getByText("Answer dialogs from neod: off")).toBeVisible();
});

test("a long command: the card says that there is more, and keeps its note and warning in view", async ({
	page,
}) => {
	// this address asks with a long command and also offers a choice that warns (the mock host)
	const card = await waitingCard(
		page,
		await sessionOnServer(page, "192.168.1.58"),
	);
	const more = card.getByRole("button", { name: "More below" });
	const text = card.getByRole("group", { name: "What is asked" });
	const fixed = [
		card.getByRole("button", { name: "Allow", exact: true }),
		card.getByRole("button", { name: "Deny" }),
		card.getByRole("button", { name: "Always…" }),
		card.getByText("Asks you to confirm"),
	];
	const check = async () => {
		for (const what of [...fixed, more])
			await expect(what).toBeInViewport({ ratio: 1 });
		await more.click();
		await expect
			.poll(() => text.evaluate((el) => el.scrollTop))
			.toBeGreaterThan(0);
		// by the keyboard to the end, where the line has nothing left to say, and back
		await text.focus();
		await page.keyboard.press("End");
		await expect(more).toBeHidden();
		await page.keyboard.press("Home");
		// a key scrolls smoothly: all the way back before anything else scrolls
		await expect.poll(() => text.evaluate((el) => el.scrollTop)).toBe(0);
		await expect(more).toBeVisible();
		// "Always…" takes the focus to its choices, with the warning whole
		await card.getByRole("button", { name: "Always…" }).click();
		await expect(card.locator(".cv-always")).toBeFocused();
		// not 1: a scroll range is whole pixels, so at its end a quarter of one can stay out
		await expect(card.getByText(/^Only works if this session/)).toBeInViewport({
			ratio: 0.98,
		});
		for (const what of fixed) await expect(what).toBeInViewport({ ratio: 1 });
		await card.getByRole("button", { name: "Always…" }).click();
		await text.evaluate((el) => {
			el.scrollTop = 0;
		});
	};
	await check();
	await lowWindow(page);
	await check();
});
