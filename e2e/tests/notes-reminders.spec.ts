import type { Page } from "@playwright/test";
import {
	type BrowserKeys,
	type FakePush,
	startFakePush,
} from "../../tests/fakes/fake-push.ts";
import { test as base, expect } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Reminders and repeats on the mock host: set in the panel, sent as a push message to a fake push service (which decrypts it
// as a browser would), opened by its address, and the next one made by ticking. On the desktop and on the phone.

// Late in the evening another zone: the time two minutes from now, which the spec types, has to be on today's date.
const hourInBerlin = new Intl.DateTimeFormat("en-GB", {
	timeZone: "Europe/Berlin",
	hour: "2-digit",
	hourCycle: "h23",
}).format(new Date());
const ZONE = hourInBerlin === "23" ? "Asia/Tokyo" : "Europe/Berlin";

const test = base.extend<{
	fake: { push: FakePush; browser: BrowserKeys };
}>({
	// biome-ignore lint/correctness/noEmptyPattern: Playwright needs the destructuring
	fake: async ({}, use) => {
		const push = await startFakePush();
		await use({ push, browser: push.subscription("/push/browser-1") });
		await push.close();
	},
	serverEnv: async ({ fake }, use) => {
		await use({
			NEO_FEATURES: "home,machines,terminal,settings,desktop,notes",
			NEO_MOCK_PUSH_ORIGIN: fake.push.origin,
			TZ: ZONE,
		});
	},
});
// The browser in another zone than the server: days and times are the server's.
test.use({ timezoneId: "America/New_York" });

/** A headless browser has no push service: its subscription is a stand-in with real keys, kept across page loads. */
async function fakeSubscription(page: Page, keys: BrowserKeys) {
	await page.addInitScript(({ endpoint, p256dh, auth }) => {
		const KEY = "e2e-fake-push-subscription";
		const current = () =>
			localStorage.getItem(KEY) === "1"
				? {
						endpoint,
						toJSON: () => ({ endpoint, keys: { p256dh, auth } }),
						unsubscribe: async () => true,
					}
				: null;
		if (typeof Notification !== "undefined")
			Object.defineProperty(Notification, "permission", {
				get: () => "granted",
			});
		if (typeof PushManager !== "undefined") {
			PushManager.prototype.subscribe = (async () => {
				localStorage.setItem(KEY, "1");
				return current();
			}) as never;
			PushManager.prototype.getSubscription = (async () => current()) as never;
		}
	}, keys);
}

/** The time on the server's clock, `minutes` from now. */
const serverTime = (minutes: number) =>
	new Intl.DateTimeFormat("en-GB", {
		timeZone: ZONE,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(new Date(Date.now() + minutes * 60_000));

test("a to-do reminds by push, its message opens it, and ticking makes the next one", async ({
	page,
	context,
	server,
	fake,
}) => {
	test.setTimeout(300_000);
	await context.grantPermissions(["notifications"], { origin: server.baseURL });
	await fakeSubscription(page, fake.browser);
	await firstRunSetup(page, server);

	// ---- a list, a to-do for today ----
	await gotoApp(page, "/notes");
	await page.getByRole("button", { name: "More kinds of page" }).click();
	await page
		.getByRole("menuitem", { name: "New database" })
		.or(page.getByRole("button", { name: "New database", exact: true }))
		.click();
	const dialog = page.getByRole("dialog", { name: "New database" });
	await dialog.getByLabel("Name").fill("Chores");
	await dialog.getByRole("button", { name: /^To-do list/ }).click();
	const line = page.getByRole("textbox", { name: "Add a to-do" });
	await line.fill("Water the plants");
	await page.getByRole("button", { name: "Due date of the new one" }).click();
	await page.locator('.db-day[aria-current="date"]').click();
	await line.press("Enter");
	await expect(line).toHaveValue("");
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}$/);
	const list = new URL(page.url()).pathname;

	// ---- reminder and repeat in the panel; nothing can arrive yet, and the panel says so ----
	await page
		.getByRole("button", { name: "Water the plants", exact: true })
		.click();
	const panel = page.getByRole("dialog", { name: "Entry in Chores" });
	await panel.getByLabel("Repeat").selectOption("Daily");
	await expect(panel.getByText(/Ticking it makes the next one/)).toBeVisible();
	await panel.getByLabel("Remind me").selectOption("At the due time");
	await expect(
		panel.getByText(/No time set: neod reminds at 09:00/),
	).toBeVisible();
	await expect(
		panel.getByText(/No device gets notifications yet/),
	).toBeVisible();
	// The editor is whole: no box of its own that scrolls its upper half out of sight.
	expect(
		await panel
			.locator(".db-field-v.is-inline")
			.evaluate((el) => el.scrollHeight - el.clientHeight),
	).toBeLessThanOrEqual(0);
	await panel
		.getByRole("link", { name: "Settings › Notifications" })
		.first()
		.click();
	const settings = appFrame(page, "settings").getByTestId(
		"settings-notifications",
	);
	await settings
		.getByRole("region", { name: "Push" })
		.getByRole("button", { name: "Turn on push on this device" })
		.click();
	await expect(
		settings.getByRole("region", { name: "Reminders of to-dos" }),
	).toBeVisible();

	// ---- a time that comes within two minutes: what is over when it is set is not sent ----
	await gotoApp(page, list);
	await page
		.getByRole("button", { name: /Change the date of Water the plants/ })
		.click();
	await page.getByText("With a time").click();
	const time = page.getByLabel("Start time");
	await time.fill(serverTime(2));
	await time.press("Enter");
	await expect
		.poll(() => fake.push.requests.length, { timeout: 170_000 })
		.toBe(1);
	const message = fake.browser.decrypt(
		fake.push.requests[0]?.body ?? Buffer.alloc(0),
	);
	expect(message.title).toBe("Water the plants");
	expect(message.body).toBe("Due now · Chores · repeats daily");
	expect(message.href).toMatch(/^\/notes\/[a-z0-9]{12}\?entry=[a-z0-9]{12}$/);

	// ---- the message opens the to-do; closing the panel leaves the list's address ----
	await gotoApp(page, message.href as string);
	await expect(panel.getByLabel("Remind me")).toHaveValue("0");
	await expect(panel.getByLabel("Repeat")).toHaveValue("day");
	await panel.getByRole("button", { name: "Close" }).click();
	await expect(panel).toHaveCount(0);
	await expect(page).not.toHaveURL(/entry=/);

	// ---- ticking makes the next one, one Undo takes both back ----
	await expect(page.getByRole("img", { name: "Repeats daily" })).toHaveCount(1);
	await page.getByRole("checkbox", { name: "Done: Water the plants" }).click();
	await expect(
		page.getByText(/^Next one: \w{3} \d+ \w{3}, \d\d:\d\d$/),
	).toBeVisible();
	await expect(
		page.getByRole("checkbox", { name: "Done: Water the plants" }),
	).toHaveCount(1);
	await page.getByRole("button", { name: "Undo" }).click();
	await expect(page.getByRole("button", { name: /^Done \d/ })).toHaveCount(0);
	await expect(page.getByRole("img", { name: "Repeats daily" })).toHaveCount(1);
});
