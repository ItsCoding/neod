import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import {
	approveNewDevice,
	firstRunSetup,
	neoCli,
	PASSWORD,
	PRESS_BUTTON,
	signIn,
} from "../fixtures/session.ts";
import { totpCode } from "../fixtures/totp.ts";

// Sign-in per network, known devices and the power button (docs/superpowers/specs/sign-in-per-network-as-built.md). The mock host
// classifies the browser's address as the LAN (loopback) and lets a request name another network in `x-neo-mock-network`; a device
// is a browser context (its own cookies). The NUC's side of an approval is the real CLI against the server's database:
// `neo device approve --button` stands in for a single press of the power button, `neo device approve` is the CLI.
test.use({ serverEnv: { NEO_MOCK_NETWORK_HEADER: "1" } });

const RUN_CLI = "Run this command on the host, with the code of this page.";
const SIGNIN_OFF_INTERNET = "Signing in from the Internet is switched off.";

/** A browser on another network than the loopback's LAN: a context of its own (its own cookies, so its own device). */
async function newDeviceOn(
	browser: Browser,
	server: MockServer,
	network: "tailscale" | "internet",
): Promise<BrowserContext> {
	return browser.newContext({
		baseURL: server.baseURL,
		extraHTTPHeaders: { "x-neo-mock-network": network },
	});
}

/** Sets up two-factor from the LAN (Settings > Sign-in security); returns the secret. Off the LAN a password alone never signs in. */
async function enrollTwoFactor(page: Page): Promise<string> {
	await page.goto("/settings/sign-in");
	await page.getByRole("button", { name: "Set up two-factor" }).click();
	// Setting up two-factor is a critical call: the password first.
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password").fill(PASSWORD);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	const setup = page.getByRole("dialog", { name: /two-factor/i });
	const secret = (
		await setup.getByLabel("Setup key", { exact: true }).inputValue()
	).replace(/\s/g, "");
	await setup.getByRole("button", { name: "Next" }).click();
	await setup.getByLabel("6-digit code").fill(totpCode(secret));
	await setup.getByRole("button", { name: "Turn on two-factor" }).click();
	await setup.getByLabel("I have stored these recovery codes").check();
	await setup.getByRole("button", { name: "Done" }).click();
	await expect(page.getByText("Authenticator app is on")).toBeVisible();
	return secret;
}

test.describe("on the LAN", () => {
	test("a new device waits for the power button; `device approve --button` stands in for the press", async ({
		browser,
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		const other = await browser.newContext({ baseURL: server.baseURL });
		const second = await other.newPage();
		await second.goto("/login");
		await second.getByLabel("Password", { exact: true }).fill(PASSWORD);
		await second.getByRole("button", { name: "Sign in" }).click();
		// The wait says which button, and how long it takes.
		await expect(second.getByText(PRESS_BUTTON)).toBeVisible();
		await expect(second.getByText(RUN_CLI)).toBeVisible();
		// five minutes where the owner's devices can approve too
		await expect(second.getByTestId("approval-countdown")).toHaveText(
			/^[0-4]:\d\d$/,
		);
		await expect(second).toHaveURL(/\/login$/);

		const printed = await approveNewDevice(server, { button: true });
		expect(printed).toMatch(/^Approved .* \(lan\)\.$/);
		await expect(second).toHaveURL(/\/home$/);
		await other.close();
	});

	test("the devices list names both browsers and marks the one in use", async ({
		browser,
		page,
		server,
	}) => {
		test.skip(
			test.info().project.name === "phone",
			"the second browser is the same on both projects",
		);
		await firstRunSetup(page, server);
		const other = await browser.newContext({ baseURL: server.baseURL });
		await signIn(await other.newPage(), server);
		await other.close();

		await gotoApp(page, "/settings/sign-in");
		const devices = appFrame(page, "settings").getByRole("list", {
			name: "Known devices",
		});
		await expect(devices.getByRole("listitem")).toHaveCount(2);
		await expect(devices.getByText("This device")).toHaveCount(1);
		// The mock host has no power button to read: the card says to use the CLI.
		await expect(
			page.getByText(
				"No power button found. Approve new devices with sudo neo device approve <code>, with the code the waiting page shows.",
			),
		).toBeVisible();
	});

	test("revoking a device ends its session: the page locks and the device needs an approval again", async ({
		page,
		server,
	}) => {
		test.skip(
			test.info().project.name === "phone",
			"the lock screen is covered on the desktop",
		);
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/sign-in");
		const id = neoCli(server, "device", "list").split(/\s+/)[0] as string;
		expect(neoCli(server, "device", "revoke", id)).toMatch(/^Revoked /);
		await page.clock.install();
		await page.clock.fastForward("01:05");
		await expect(
			page.getByRole("dialog", { name: "Signed out" }),
		).toBeVisible();
		// The device is revoked: signing in is a new device, which waits for the button.
		await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
		await page.getByRole("button", { name: "Sign in" }).click();
		await expect(page.getByText(PRESS_BUTTON)).toBeVisible();
	});
});

test.describe("from Tailscale", () => {
	test("an unknown device needs two-factor, then waits for the CLI (the button is not offered), then works", async ({
		browser,
		page,
		server,
	}) => {
		test.skip(
			test.info().project.name === "phone",
			"the new-device flow is the same on both projects",
		);
		await firstRunSetup(page, server);
		// Off the LAN a password alone is refused until two-factor is set up.
		const tailnet = await newDeviceOn(browser, server, "tailscale");
		const away = await tailnet.newPage();
		await away.goto("/login");
		await away.getByLabel("Password", { exact: true }).fill(PASSWORD);
		await away.getByRole("button", { name: "Sign in" }).click();
		await expect(
			away.getByText("Set up two-factor authentication on your LAN first."),
		).toBeVisible();

		const secret = await enrollTwoFactor(page);
		await away.getByLabel("Password", { exact: true }).fill(PASSWORD);
		await away.getByRole("button", { name: "Sign in" }).click();
		// A code (the next step's: setup used this one), then the wait for the CLI.
		await away
			.getByLabel("Code", { exact: true })
			.fill(totpCode(secret, Date.now() + 30_000));
		await away.getByRole("button", { name: "Sign in" }).click();
		await expect(away.getByText(RUN_CLI)).toBeVisible();
		await expect(away.getByText(PRESS_BUTTON)).toHaveCount(0);
		await expect(
			away.getByText(/sudo neo device approve [a-z2-9]{6}$/),
		).toBeVisible();

		// The power button does not approve a device of a network that asks for the CLI.
		expect(() => neoCli(server, "device", "approve", "--button")).toThrow();
		await expect(away.getByText(RUN_CLI)).toBeVisible();

		const printed = await approveNewDevice(server);
		expect(printed).toMatch(/^Approved .* \(tailscale\)\.$/);
		await expect(away).toHaveURL(/\/home$/);
		await tailnet.close();
	});

	test("a device the NUC never saw on the LAN is turned away where new devices are not allowed", async ({
		browser,
		page,
		server,
	}) => {
		test.skip(
			test.info().project.name === "phone",
			"the new-device flow is the same on both projects",
		);
		await firstRunSetup(page, server);
		const secret = await enrollTwoFactor(page);
		// Tailscale takes no new devices any more.
		await gotoApp(page, "/settings/access");
		await page.getByLabel("New devices on Tailscale").selectOption("none");
		await page.getByRole("button", { name: "Save" }).click();
		const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
		await confirm.getByLabel("Password").fill(PASSWORD);
		// Setup used this step's code, and a step is accepted once: the next step's.
		await confirm
			.getByLabel("Code")
			.fill(totpCode(secret, Date.now() + 30_000));
		await confirm.getByRole("button", { name: "Confirm" }).click();
		await expect(page.getByText("Access by network saved")).toBeVisible();

		const tailnet = await newDeviceOn(browser, server, "tailscale");
		const away = await tailnet.newPage();
		await away.goto("/login");
		await away.getByLabel("Password", { exact: true }).fill(PASSWORD);
		await away.getByRole("button", { name: "Sign in" }).click();
		await expect(
			away.getByText("This device is not known. Sign in on your LAN once."),
		).toBeVisible();
		await tailnet.close();
	});
});

test.describe("from the Internet", () => {
	test("sign-in is switched off by default: only the sentence, no password field", async ({
		browser,
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		const net = await newDeviceOn(browser, server, "internet");
		const away = await net.newPage();
		await away.goto("/login");
		await expect(away.getByText(SIGNIN_OFF_INTERNET)).toBeVisible();
		await expect(away.getByLabel("Password", { exact: true })).toHaveCount(0);
		await net.close();
	});
});

test.describe("inside a session", () => {
	test("a session that ended locks the desktop over its windows, and signing in again lifts the lock", async ({
		page,
		server,
	}) => {
		test.skip(
			test.info().project.name === "phone",
			"the windows are the desktop's",
		);
		await page.clock.install();
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/sign-in");
		const frame = appFrame(page, "settings");
		await expect(frame).toBeVisible();
		// The shell saves the layout a moment after a window opens.
		await expect
			.poll(() =>
				page.evaluate(() => localStorage.getItem("neo-desktop:v2") ?? ""),
			)
			.toContain('"app":"settings"');
		const saved = await page.evaluate(() =>
			localStorage.getItem("neo-desktop:v2"),
		);

		// The session ends on the server (the owner ran `sudo neo sessions revoke`); the next heartbeat finds out.
		neoCli(server, "sessions", "revoke");
		await page.clock.fastForward("01:05");
		const lock = page.getByRole("dialog", { name: "Signed out" });
		await expect(lock).toBeVisible();
		// The window is still mounted under it, the address did not change, and the saved layout is untouched.
		await expect(frame).toBeAttached();
		await expect(page).toHaveURL(/\/settings\/sign-in$/);
		expect(
			await page.evaluate(() => localStorage.getItem("neo-desktop:v2")),
		).toBe(saved);

		// The device is still known: the password alone signs in, over the same windows.
		await lock.getByLabel("Password", { exact: true }).fill(PASSWORD);
		await lock.getByRole("button", { name: "Sign in" }).click();
		await expect(lock).toHaveCount(0);
		await expect(frame).toBeVisible();
		await expect(page).toHaveURL(/\/settings\/sign-in$/);
	});

	test("saving the network access asks to confirm first, once", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/access");
		await page.getByLabel("Docker on Tailscale").selectOption("full");
		await page.getByRole("button", { name: "Save" }).click();
		const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
		await expect(confirm).toBeVisible();
		await expect(
			confirm.getByText("Confirm with your password."),
		).toBeVisible();
		await confirm.getByLabel("Password").fill(PASSWORD);
		await confirm.getByRole("button", { name: "Confirm" }).click();
		await expect(page.getByText("Access by network saved")).toBeVisible();

		// One confirmation, one call: the next save asks again.
		await page.getByLabel("Docker on Tailscale").selectOption("hidden");
		await page.getByRole("button", { name: "Save" }).click();
		await expect(
			page.getByRole("dialog", { name: "Confirm it's you" }),
		).toBeVisible();
	});

	test("a wrong password in the confirm dialog keeps it open with the server's sentence", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/access");
		await page.getByLabel("Docker on Tailscale").selectOption("full");
		await page.getByRole("button", { name: "Save" }).click();
		const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
		await confirm.getByLabel("Password").fill("not the password");
		await confirm.getByRole("button", { name: "Confirm" }).click();
		await expect(confirm.getByRole("alert")).toBeVisible();
		await expect(confirm).toBeVisible();
	});
});
