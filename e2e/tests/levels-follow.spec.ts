import type { Browser, Page } from "@playwright/test";
import {
	expect,
	type MockServer,
	pinDomTerminalRenderer,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import {
	approveNewDevice,
	firstRunSetup,
	PASSWORD,
} from "../fixtures/session.ts";
import { totpCode } from "../fixtures/totp.ts";

// A page that is open follows the access levels: the LAN lowers two of them for Tailscale, and a browser there that has a
// terminal and a live page open sees both end, with the sentence of a refused call and without trying again. The LAN's own
// terminal goes on over the same socket. A browser "from Tailscale" is a context that names that network in
// `x-neo-mock-network` (see `access.spec.ts`).

test.use({
	serverEnv: {
		NEO_FEATURES: "home,terminal,settings,desktop,activity",
		NEO_MOCK_NETWORK_HEADER: "1",
	},
});

const STEP = 30_000;
const step = () => Math.floor(Date.now() / STEP);

/** Turns two-factor on from the LAN; returns the secret to make codes with. */
async function enrollTwoFactor(page: Page): Promise<string> {
	await page.goto("/settings/sign-in");
	await page.getByRole("button", { name: "Set up two-factor" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password").fill(PASSWORD);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	const setup = page.getByRole("dialog", { name: /two-factor/i });
	const secret = (
		await setup.getByLabel("Setup key", { exact: true }).inputValue()
	)
		.split(" ")
		.join("");
	await setup.getByRole("button", { name: "Next" }).click();
	await setup.getByLabel("6-digit code").fill(totpCode(secret));
	await setup.getByRole("button", { name: "Turn on two-factor" }).click();
	await setup.getByLabel("I have stored these recovery codes").check();
	await setup.getByRole("button", { name: "Done" }).click();
	await expect(page.getByText("Authenticator app is on")).toBeVisible();
	return secret;
}

/** A browser of the size of this project that signs in from Tailscale and is approved on the host. */
async function signInFromTailscale(
	browser: Browser,
	server: MockServer,
	secret: string,
	phone: boolean,
) {
	const context = await browser.newContext({
		baseURL: server.baseURL,
		colorScheme: "dark",
		...(phone
			? {
					viewport: { width: 390, height: 844 },
					isMobile: true,
					hasTouch: true,
				}
			: { viewport: { width: 1440, height: 900 } }),
		extraHTTPHeaders: { "x-neo-mock-network": "tailscale" },
	});
	await pinDomTerminalRenderer(context);
	const page = await context.newPage();
	await page.goto("/login");
	await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in" }).click();
	await page
		.getByLabel("Code", { exact: true })
		.fill(totpCode(secret, Date.now() + STEP));
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(
		page.getByText("Run this command on the host, with the code of this page."),
	).toBeVisible();
	await approveNewDevice(server);
	await expect(page).toHaveURL(/\/home$/);
	return { context, page };
}

/** A new host session that this page controls, with one command run in it. */
async function openTerminal(page: Page, name: string, word: string) {
	await page.goto("/terminal/new");
	await page.getByLabel("Session name").fill(name);
	await page.getByRole("button", { name: /^(Create|Start) session$/ }).click();
	await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
	await echo(page, word);
}

async function echo(page: Page, word: string) {
	await expect(page.locator(".xterm-rows")).toBeVisible();
	await page.locator(".xterm-helper-textarea").focus();
	await page.keyboard.type(`echo ${word}`);
	await page.keyboard.press("Enter");
	await expect(
		page
			.locator(".xterm-rows > div")
			.filter({ hasText: new RegExp(`^${word}\\s*$`) }),
	).toHaveCount(1);
}

/** The terminal sockets this page has opened from now on. */
function terminalSockets(page: Page): string[] {
	const opened: string[] = [];
	page.on("websocket", (socket) => {
		if (socket.url().includes("/ws/terminal/")) opened.push(socket.url());
	});
	return opened;
}

test("a lowered level ends an open terminal and a live page on that network, and leaves the LAN's terminal alone", async ({
	browser,
	page,
	server,
}) => {
	// A code is accepted once, so the save waits for the next time step.
	test.setTimeout(150_000);
	const phone = test.info().project.name === "phone";
	await firstRunSetup(page, server);
	const secret = await enrollTwoFactor(page);
	const away = await signInFromTailscale(browser, server, secret, phone);
	const used = step() + 1;

	await openTerminal(away.page, "away", "from-tailscale");
	// The live page: on a desktop a second window beside the terminal. A phone shows one app at a time, so it is a second tab.
	const live = phone ? await away.context.newPage() : away.page;
	await gotoApp(live, "/activity/processes");
	await expect(
		appFrame(live, "activity").getByText("Live, every 3 s"),
	).toBeVisible();
	const awaySockets = terminalSockets(away.page);
	// The page that saves is loaded before the LAN's terminal exists, so it does not bring that window up and take it over.
	await gotoApp(page, "/settings/access");
	const lan = await page.context().newPage();
	const lanSockets = terminalSockets(lan);
	await openTerminal(lan, "home", "from-lan");
	await page.bringToFront();
	await page.getByLabel("Host terminal on Tailscale").selectOption("view");
	await page.getByLabel("Activity on Tailscale").selectOption("hidden");
	await page.getByRole("button", { name: "Save" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password").fill(PASSWORD);
	await expect.poll(step, { timeout: 40_000 }).toBeGreaterThanOrEqual(used);
	await confirm
		.getByLabel("Code", { exact: true })
		.fill(totpCode(secret, Date.now() + STEP));
	const before = awaySockets.length;
	await confirm.getByRole("button", { name: "Confirm" }).click();
	await expect(page.getByText("Access by network saved")).toBeVisible();

	await expect(
		away.page.getByText(
			"Host terminal is view only from Tailscale. Changes need your LAN.",
		),
	).toBeVisible({ timeout: 5_000 });
	await expect(away.page.getByText("Terminal not allowed")).toBeVisible();
	await expect(
		live.getByText("Activity is not available from Tailscale.").first(),
	).toBeVisible({ timeout: 5_000 });
	await expect(
		appFrame(live, "activity").getByText("Live, every 3 s"),
	).toHaveCount(0);
	// Neither page asks again and again.
	await away.page.waitForTimeout(4_000);
	expect(awaySockets.slice(before)).toEqual([]);

	await echo(lan, "still-here");
	expect(lanSockets).toHaveLength(1);
	await away.context.close();
});
