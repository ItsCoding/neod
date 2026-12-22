import type { Page } from "@playwright/test";
import {
	type BrowserKeys,
	type FakePush,
	startFakePush,
} from "../../tests/fakes/fake-push.ts";
import { type FakeSmtp, startFakeSmtp } from "../../tests/fakes/fake-smtp.ts";
import { setUpRepository } from "../fixtures/backups.ts";
import {
	test as base,
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
} from "../fixtures/mock-server.ts";
import { appFrame } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// Notifications (B7): e-mail through a fake SMTP server and push through a fake push service, both in this process (nothing real is
// sent). The browser's own push subscription is faked in the page (a headless browser cannot reach a real push service): the keys
// are real, so the fake push service decrypts what neo sends, as a browser would. The mock host's restic is set to fail every
// backup (`NEO_MOCK_RESTIC_FAIL=backup`) so a failed backup is a thing a spec can make.

interface Fakes {
	smtp: FakeSmtp;
	push: FakePush;
	browser: BrowserKeys;
}

const test = base.extend<{ fakes: Fakes }>({
	// biome-ignore lint/correctness/noEmptyPattern: Playwright needs the destructuring
	fakes: async ({}, use) => {
		const smtp = await startFakeSmtp({
			mode: "plain",
			auth: "PLAIN",
			user: "neo",
			password: "e2e-secret-pw",
		});
		const push = await startFakePush();
		await use({ smtp, push, browser: push.subscription("/push/browser-1") });
		await smtp.close();
		await push.close();
	},
	serverEnv: async ({ fakes }, use) => {
		await use({
			NEO_FEATURES: `${DOCKER_FEATURES},machines.backups`,
			NEO_MOCK_PUSH_ORIGIN: fakes.push.origin,
			NEO_MOCK_RESTIC_FAIL: "backup",
		});
	},
});

/** Opens a page and waits for its app; the production build's chunks can be slow to arrive on a busy machine. */
async function open(page: Page, href: string) {
	await page.goto(href);
	const app = href.split("/").filter(Boolean)[0] ?? "home";
	await expect(appFrame(page, app)).toBeVisible({ timeout: 30_000 });
}

test("e-mail and push: set up, send tests, and a failed backup tells you once on each", async ({
	page,
	context,
	server,
	fakes,
}) => {
	test.setTimeout(180_000);
	await context.grantPermissions(["notifications"], { origin: server.baseURL });
	// A headless browser has no push service: its subscription is a stand-in with real keys, kept across page loads.
	await context.addInitScript(({ endpoint, p256dh, auth }) => {
		const KEY = "e2e-fake-push-subscription";
		const current = () =>
			localStorage.getItem(KEY) === "1"
				? {
						endpoint,
						toJSON: () => ({ endpoint, keys: { p256dh, auth } }),
						unsubscribe: async () => {
							localStorage.removeItem(KEY);
							return true;
						},
					}
				: null;
		// the permission prompt of a headless browser is not answerable: it is allowed here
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
	}, fakes.browser);
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);

	// ---- e-mail ----
	await open(page, "/settings/notifications");
	const settings = appFrame(page, "settings").getByTestId(
		"settings-notifications",
	);
	await settings.getByLabel("SMTP server").fill("127.0.0.1");
	await settings.getByLabel("Security").selectOption("none");
	await expect(settings.getByText("No encryption")).toBeVisible();
	await settings
		.getByLabel("Port", { exact: true })
		.fill(String(fakes.smtp.port));
	await settings.getByLabel(/^User name/).fill("neo");
	await settings.getByLabel(/^Password/).fill("e2e-secret-pw");
	await settings.getByLabel("From").fill("neo@example.org");
	// exact: a plain "To" is a substring match and also finds the switch "Claude Code stopped with an ..."
	await settings.getByLabel("To", { exact: true }).fill("owner@example.org");
	await settings.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("E-mail settings saved")).toBeVisible();
	// the password is write-only: the form does not have it back
	const password = settings.getByLabel(/^Password/);
	await expect(password).toHaveValue("");
	await expect(password).toHaveAttribute("placeholder", "Not changed");
	expect(await page.content()).not.toContain("e2e-secret-pw");

	const email = settings.getByRole("region", { name: "E-mail" });
	await email.getByRole("button", { name: "Send a test" }).click();
	await expect.poll(() => fakes.smtp.mails.length).toBe(1);
	expect(fakes.smtp.mails[0]?.data).toContain("Subject: neod test message");
	expect(fakes.smtp.mails[0]?.to).toEqual(["owner@example.org"]);
	expect(
		Buffer.from(fakes.smtp.authPayloads[0] ?? "", "base64").toString(),
	).toBe("\0neo\0e2e-secret-pw");

	// ---- push ----
	const pushCard = settings.getByRole("region", { name: "Push" });
	await pushCard
		.getByRole("button", { name: "Turn on push on this device" })
		.click();
	await expect(pushCard.getByText("On for this device")).toBeVisible();
	await expect(pushCard.getByText("This device").first()).toBeVisible();
	await pushCard.getByRole("button", { name: "Send a test" }).click();
	await expect.poll(() => fakes.push.requests.length).toBe(1);
	const test1 = fakes.push.requests[0];
	expect(test1?.path).toBe("/push/browser-1");
	expect(test1?.headers.authorization).toMatch(/^vapid t=.+, k=.+$/);
	expect(test1?.headers["content-encoding"]).toBe("aes128gcm");
	expect(fakes.browser.decrypt(test1?.body ?? Buffer.alloc(0))).toMatchObject({
		title: "neod test message",
	});

	// ---- a failed backup: one mail and one push ----
	await setUpRepository(page);
	await open(page, "/backups/settings");
	const backups = appFrame(page, "backups");
	const card = backups.getByRole("region", { name: "Notifications" });
	await expect(card.getByText(/E-mail to owner@example.org/)).toBeVisible();
	await expect(card.getByText(/Push to 1 device/)).toBeVisible();
	// "never backed up" would announce the item as soon as backups are switched on; this spec is about the failure
	const never = card.getByRole("switch", {
		name: "An item was never backed up",
	});
	await never.click({ force: true });
	await expect(never).not.toBeChecked();

	await open(page, "/backups");
	await backups
		.locator('[data-testid="bk-row"][aria-label^="jellyfin,"]')
		.getByRole("button", { name: "Turn on backups for jellyfin" })
		.click();
	await page
		.getByRole("dialog", { name: "Turn on backups" })
		.getByRole("button", { name: "Turn on backups" })
		.click();
	await backups
		.getByRole("link", { name: "jellyfin", exact: true })
		.first()
		.click();
	await backups.getByRole("button", { name: "Back up now" }).first().click();
	await page
		.getByRole("dialog", { name: "Back up now" })
		.getByRole("button", { name: "Back up", exact: true })
		.click();

	const failedMails = () =>
		fakes.smtp.mails.filter((m) =>
			m.data.includes("The backup of jellyfin failed"),
		);
	await expect.poll(() => failedMails().length, { timeout: 90_000 }).toBe(1);
	await expect.poll(() => fakes.push.requests.length).toBe(2);
	const message = fakes.browser.decrypt(
		fakes.push.requests[1]?.body ?? Buffer.alloc(0),
	);
	expect(message.title).toBe("The backup of jellyfin failed");
	expect(message.href).toMatch(/^\/backups\/item\//);
	expect(failedMails()[0]?.data).toContain(
		"[neod] The backup of jellyfin failed",
	);
	// still failed, still one: a state that lasts is not announced again
	await page.waitForTimeout(8_000);
	expect(failedMails()).toHaveLength(1);
	expect(fakes.push.requests).toHaveLength(2);

	// ---- the log, and a device the push service has dropped (410) ----
	await open(page, "/settings/notifications");
	await expect(settings.getByText("A backup failed").first()).toBeVisible();
	await expect(settings.getByText("Test message").first()).toBeVisible();
	fakes.push.status = 410;
	await settings
		.getByRole("region", { name: "Push" })
		.getByRole("button", { name: "Send a test" })
		.click();
	await expect(
		settings.getByText("No device gets push messages yet."),
	).toBeVisible();
});
