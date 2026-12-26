import type { Browser, Page } from "@playwright/test";
import { stackEntry } from "../fixtures/docker.ts";
import {
	DOCKER_ONLY,
	expect,
	type MockServer,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import {
	approveNewDevice,
	firstRunSetup,
	PASSWORD,
} from "../fixtures/session.ts";
import { totpCode } from "../fixtures/totp.ts";

// The network access policy (docs/superpowers/specs/2026-12-01-network-access-policy-design.md) on the mock host. The browser is on
// the loopback address, which is the LAN; the mock host (started with NEO_MOCK_NETWORK_HEADER=1, e2e only) lets a request name
// another network in `x-neo-mock-network`. A session belongs to the network it was made on, so a browser "from Tailscale" is a
// browser of its own (a context with that header) that signs in there: off the LAN that needs two-factor, and a device the NUC has
// not seen waits for the CLI. The policy is saved from the LAN before two-factor is set up (a save asks for the password, and for a
// code once two-factor is on).
test.use({
	serverEnv: { NEO_FEATURES: DOCKER_ONLY, NEO_MOCK_NETWORK_HEADER: "1" },
});

/** Turns two-factor on from the LAN (Settings › Sign-in security); returns the secret to make codes with. Setting it up asks for the password. */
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

/**
 * A browser of its own on another network: signs in there with the password and a code (the step after the one setup used: a step is
 * accepted once), and the device waits for the CLI (`neo device approve`) before the desktop opens.
 */
async function signInAway(
	browser: Browser,
	server: MockServer,
	network: "tailscale" | "internet",
	secret: string,
): Promise<Page> {
	const context = await browser.newContext({
		baseURL: server.baseURL,
		viewport: { width: 1440, height: 900 },
		colorScheme: "dark",
		extraHTTPHeaders: { "x-neo-mock-network": network },
	});
	const away = await context.newPage();
	await away.goto("/login");
	await away.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await away.getByRole("button", { name: "Sign in" }).click();
	await away
		.getByLabel("Code", { exact: true })
		.fill(totpCode(secret, Date.now() + 30_000));
	await away.getByRole("button", { name: "Sign in" }).click();
	await expect(
		away.getByText("Run this command on the host, with the code of this page."),
	).toBeVisible();
	await approveNewDevice(server);
	await expect(away).toHaveURL(/\/home$/);
	return away;
}

/** The view only line of one app (other windows may be open with a banner of their own). */
const banner = (page: Page, app: string) =>
	appFrame(page, app).locator(".acc-banner");
const dock = (page: Page) => page.getByRole("toolbar", { name: "Dock" });

test("from Tailscale, Docker is view only: the banner says so and a change gives the server's sentence", async ({
	browser,
	page,
	server,
}) => {
	test.skip(
		test.info().project.name === "phone",
		"the second browser is a desktop; the phone project covers the LAN",
	);
	await firstRunSetup(page, server);
	const secret = await enrollTwoFactor(page);
	const away = await signInAway(browser, server, "tailscale", secret);
	await gotoApp(away, "/docker");
	await expect(banner(away, "docker")).toHaveText(
		"View only from Tailscale · changes need your LAN",
	);
	// Looking works.
	await expect(stackEntry(away, "vaultwarden")).toBeVisible();

	await stackEntry(away, "vaultwarden")
		.getByRole("button", { name: "Actions for vaultwarden" })
		.click();
	await away
		.getByRole("menuitem", { name: /^Stop stack/ })
		.or(away.getByRole("button", { name: /^Stop stack/ }))
		.first()
		.click();
	await expect(
		away
			.getByText("Docker is view only from Tailscale. Changes need your LAN.")
			.first(),
	).toBeVisible();
	await expect(stackEntry(away, "vaultwarden")).toContainText("Running");
});

test("Settings › Access by network says which network you are on, and from Tailscale is read only", async ({
	browser,
	page,
	server,
}) => {
	test.skip(
		test.info().project.name === "phone",
		"the second browser is a desktop; the phone project covers the LAN",
	);
	await firstRunSetup(page, server);
	const secret = await enrollTwoFactor(page);
	const away = await signInAway(browser, server, "tailscale", secret);
	await gotoApp(away, "/settings/access");
	await expect(
		away.getByText(/^This browser counts as Tailscale \(/),
	).toBeVisible();
	// Settings is view only from Tailscale in the recommended policy: the pickers are there, but disabled, the sign-in rules too.
	await expect(away.getByLabel("Docker on Tailscale")).toBeDisabled();
	await expect(away.getByLabel("Sign-in on Internet")).toBeDisabled();
	await expect(away.getByRole("button", { name: "Save" })).toHaveCount(0);

	// From the LAN the same page edits.
	await gotoApp(page, "/settings/access");
	await expect(page.getByText(/^This browser counts as LAN \(/)).toBeVisible();
	await expect(page.getByLabel("Docker on Tailscale")).toBeEnabled();
	await expect(page.getByLabel("Docker on Tailscale")).toHaveValue("view");
	await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
});

test("a save is one button in a footer that counts the changes, and its password confirm lists them with the password in focus", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/access");
	// One save for the whole page: the Sign-in block and the apps share it.
	await expect(page.getByRole("button", { name: "Save" })).toHaveCount(1);
	await page.getByLabel("Docker on Tailscale").selectOption("full");
	await page.getByLabel("Sign-in on Internet").check({ force: true });
	await expect(page.getByText("2 unsaved changes")).toBeVisible();
	// Internet sign-in with "New browsers: Not allowed" gets a hint before the save.
	await expect(
		page.getByText(/new devices are not allowed there/),
	).toBeVisible();
	await page.getByRole("button", { name: "Save" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	const list = confirm.getByRole("list", { name: "Changes to confirm" });
	await expect(list.getByRole("listitem")).toHaveCount(2);
	await expect(list).toContainText("Docker from Tailscale: View only → Full");
	await expect(list).toContainText("May sign in from Internet: off → on");
	await expect(confirm.getByLabel("Password")).toBeFocused();
	await confirm.getByLabel("Password").fill(PASSWORD);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	await expect(page.getByText("Access by network saved")).toBeVisible();
	await expect(page.getByText(/unsaved change/)).toHaveCount(0);
});

test("from the LAN the policy can be changed and the new level applies at once", async ({
	browser,
	page,
	server,
}) => {
	test.skip(
		test.info().project.name === "phone",
		"the second browser is a desktop; the phone project covers the LAN",
	);
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/access");
	await page.getByLabel("Docker on Tailscale").selectOption("full");
	await page.getByRole("button", { name: "Save" }).click();
	// A save is a critical call: the password first.
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password").fill(PASSWORD);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	await expect(page.getByText("Access by network saved")).toBeVisible();

	const secret = await enrollTwoFactor(page);
	const away = await signInAway(browser, server, "tailscale", secret);
	await gotoApp(away, "/docker");
	await expect(banner(away, "docker")).toHaveCount(0);
});

test("from the Internet, Docker is not in the Dock and a link to it says so", async ({
	browser,
	page,
	server,
}) => {
	test.skip(
		test.info().project.name === "phone",
		"the second browser is a desktop; the phone project covers the LAN",
	);
	await firstRunSetup(page, server);
	await expect(
		dock(page).getByRole("button", { name: "Docker", exact: true }),
	).toBeVisible();

	// Signing in from the Internet is off in the recommended policy: the LAN switches it on, and new devices come with the CLI.
	await gotoApp(page, "/settings/access");
	await page.getByLabel("Sign-in on Internet").check({ force: true });
	await page.getByLabel("New browsers on Internet").selectOption("cli");
	await page.getByRole("button", { name: "Save" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password").fill(PASSWORD);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	await expect(page.getByText("Access by network saved")).toBeVisible();

	const secret = await enrollTwoFactor(page);
	const away = await signInAway(browser, server, "internet", secret);
	await away.goto("/desktop?open=/docker");
	await expect(
		away
			.getByRole("alert")
			.getByText("Docker is not available from the Internet."),
	).toBeVisible();
	await expect(appFrame(away, "docker")).toHaveCount(0);
	await expect(dock(away)).toBeVisible();
	await expect(
		dock(away).getByRole("button", { name: "Docker", exact: true }),
	).toHaveCount(0);
	// The apps the policy leaves are still there.
	await expect(
		dock(away).getByRole("button", { name: "App Drawer" }),
	).toBeVisible();
});

test("from the LAN everything is as before: no banner, Docker works", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker");
	await expect(banner(page, "docker")).toHaveCount(0);
	await stackEntry(page, "vaultwarden")
		.getByRole("button", { name: "Actions for vaultwarden" })
		.click();
	await page
		.getByRole("menuitem", { name: /^Stop stack/ })
		.or(page.getByRole("button", { name: /^Stop stack/ }))
		.first()
		.click();
	await expect(stackEntry(page, "vaultwarden")).toContainText("Stopped", {
		timeout: 15_000,
	});
});
