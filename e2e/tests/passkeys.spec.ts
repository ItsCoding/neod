import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import {
	addVirtualAuthenticator,
	copyCredentials,
	setTapping,
	setUserVerified,
	type VirtualAuthenticator,
} from "../fixtures/passkeys.ts";
import {
	approveNewDevice,
	confirmWithPassword,
	firstRunSetup,
	neoCli,
	PASSWORD,
	signOut,
} from "../fixtures/session.ts";
import { totpCode } from "../fixtures/totp.ts";

// Passkeys (docs/superpowers/specs/2026-12-13-passkeys-design.md) with Chromium's virtual authenticator. A passkey's RP ID must be a
// domain name, so the panel is opened as http://localhost:<port> (`E2E_BASE_HOST`) and the mock host takes `localhost` as its RP ID
// (`NEO_MOCK_PASSKEY_RP_ID`, mock only). A browser "on" another network is a context that sends `x-neo-mock-network`; a synced passkey
// is the credential copied to that context's authenticator. The NUC's side of an approval is the real CLI.
test.use({
	serverEnv: {
		E2E_BASE_HOST: "localhost",
		NEO_MOCK_PASSKEY_RP_ID: "localhost",
		NEO_MOCK_NETWORK_HEADER: "1",
		NEO_FEATURES: "home,machines,terminal,settings,desktop,assistant",
	},
});

// The sentences of spec section 13 (packages/shared/src/passkeys.ts), as the panel shows them.
const RUN_CLI = "Run this command on the host, with the code of this page.";
const PASSKEY_RECOVERY =
	"Lost your passkey? Sign in on your LAN with your password and code.";
const PASSWORDLESS_ON =
	"Password and code are switched off. Sign in with a passkey.";
const PASSWORDLESS_RECOVERY =
	"Lost your passkeys? Run sudo neo passkey only-off on the host, then sign in with your password and code.";
const CODE_WITH_PASSKEY_GOES = "Passkeys will stop asking for a code as well.";
const CODE_WITH_PASSKEY_OFF =
	"Two-factor authentication is off, so passkeys no longer ask for a code.";
const PASSKEY_FAILED =
	"That passkey did not work. Try again or use your password and code.";
const PASSKEY_CANCELLED = "The passkey prompt was closed.";
const LAST_WARNING =
	"This is your last passkey that works. Password and code will work again on Internet.";

const STEP_MS = 30_000;

test.beforeEach(() => {
	test.skip(
		test.info().project.name === "phone",
		"the browser side is the same on the phone; the desktop project covers it",
	);
});

const confirmDialog = (page: Page) =>
	page.getByRole("dialog", { name: "Confirm it's you" });

/** Answers the confirm dialog with the passkey (and the code when the dialog asks for one). */
async function confirmWithPasskey(page: Page, code?: string) {
	const confirm = confirmDialog(page);
	if (code) await confirm.getByLabel("Code", { exact: true }).fill(code);
	await confirm.getByRole("button", { name: "Use a passkey" }).click();
	await expect(confirm).toHaveCount(0);
}

const passkeyList = (page: Page) =>
	page.getByRole("list", { name: "Passkeys" });

/** Settings > Sign-in security: adds a passkey, confirming with the password. */
async function addPasskey(
	page: Page,
	name: string,
	confirm = confirmWithPassword,
) {
	await page.goto("/settings/sign-in");
	await page.getByLabel("Name of the new passkey").fill(name);
	await page.getByRole("button", { name: "Add a passkey" }).click();
	await confirm(page);
	await expect(
		passkeyList(page).getByText(name, { exact: true }),
	).toBeVisible();
}

/** The first run, a virtual authenticator and one passkey, made on the LAN with the password. */
async function setUp(page: Page, server: MockServer) {
	await firstRunSetup(page, server);
	const authenticator = await addVirtualAuthenticator(page);
	await addPasskey(page, "MacBook Touch ID");
	return authenticator;
}

/** A browser of its own on another network, with a copy of the passkey (it syncs). */
async function otherBrowser(
	browser: Browser,
	server: MockServer,
	network: "tailscale" | "internet",
	from: VirtualAuthenticator,
): Promise<{
	context: BrowserContext;
	page: Page;
	authenticator: VirtualAuthenticator;
}> {
	const context = await browser.newContext({
		baseURL: server.baseURL,
		viewport: { width: 1440, height: 900 },
		extraHTTPHeaders: { "x-neo-mock-network": network },
	});
	const page = await context.newPage();
	const authenticator = await addVirtualAuthenticator(page);
	expect(await copyCredentials(from, authenticator)).toBeGreaterThan(0);
	return { context, page, authenticator };
}

/** Settings > Access: the sign-in rules of the Internet, saved from the LAN with the confirm of `confirm`. */
async function setInternet(
	page: Page,
	rules: { passkeyOnly: boolean },
	confirm: (page: Page) => Promise<void>,
) {
	await gotoApp(page, "/settings/access");
	await page.getByLabel("Sign-in on Internet").check({ force: true });
	await page.getByLabel("New browsers on Internet").selectOption("cli");
	await page
		.getByLabel("Sign in with on Internet")
		.selectOption(rules.passkeyOnly ? "passkey" : "either");
	await page.getByRole("button", { name: "Save" }).click();
	await confirm(page);
	await expect(page.getByText("Access by network saved")).toBeVisible();
}

/** Makes an API token through the dialog (a critical call) with `confirm`; returns once the token is shown. */
async function createToken(
	page: Page,
	name: string,
	confirm: (page: Page) => Promise<void>,
) {
	await gotoApp(page, "/settings/keys");
	await page.getByRole("button", { name: "New token" }).click();
	const dialog = page.getByRole("dialog", { name: "New API token" });
	await dialog.getByLabel("Name").fill(name);
	await dialog.getByRole("button", { name: "Create token" }).click();
	await confirm(page);
	const shown = page.getByRole("dialog", { name: "Token created" });
	await expect(shown.getByText("This token is shown only once.")).toBeVisible();
	await shown.getByRole("button", { name: "Done" }).click();
}

/** Two-factor from Settings > Sign-in security (confirm with the password); returns the secret and the 10 recovery codes. */
async function enrollTwoFactor(
	page: Page,
): Promise<{ secret: string; codes: string[] }> {
	await page.goto("/settings/sign-in");
	await page.getByRole("button", { name: "Set up two-factor" }).click();
	await confirmWithPassword(page);
	const setup = page.getByRole("dialog", { name: /two-factor/i });
	const secret = (
		await setup.getByLabel("Setup key", { exact: true }).inputValue()
	).replace(/\s/g, "");
	await setup.getByRole("button", { name: "Next" }).click();
	await setup.getByLabel("6-digit code").fill(totpCode(secret));
	await setup.getByRole("button", { name: "Turn on two-factor" }).click();
	await expect(setup.locator(".set-codes code")).toHaveCount(10);
	const codes = await setup.locator(".set-codes code").allTextContents();
	await setup.getByLabel("I have stored these recovery codes").check();
	await setup.getByRole("button", { name: "Done" }).click();
	await expect(page.getByText("Authenticator app is on")).toBeVisible();
	return { secret, codes };
}

const signInWithPasskey = (page: Page) =>
	page.getByRole("button", { name: "Sign in with passkey" });

test("adds a passkey with the password alone, and it shows as never used", async ({
	page,
	server,
}) => {
	await setUp(page, server);
	await expect(passkeyList(page)).toContainText("Never used");
});

test("signs in with the passkey on a known device, no approval, and the list shows the last use", async ({
	page,
	server,
}) => {
	await setUp(page, server);
	await signOut(page);
	await signInWithPasskey(page).click();
	await expect(page).toHaveURL(/\/home$/);
	await page.goto("/settings/sign-in");
	await expect(passkeyList(page)).toContainText(/Last used .* from LAN/);
});

test("a synced passkey on Tailscale signs in, and the new device waits for the CLI", async ({
	browser,
	page,
	server,
}) => {
	const first = await setUp(page, server);
	const away = await otherBrowser(browser, server, "tailscale", first);
	// No click: the page opens with the passkey and asks for it.
	await away.page.goto("/login");
	await expect(away.page.getByText(RUN_CLI)).toBeVisible();
	await approveNewDevice(server);
	await expect(away.page).toHaveURL(/\/home$/);
	await away.context.close();
});

test("asks for the passkey by itself in a page opened later, but not right after a log out", async ({
	context,
	page,
	server,
}) => {
	const first = await setUp(page, server);
	await signOut(page);
	await expect(signInWithPasskey(page)).toBeVisible();
	// Nothing to wait for: give an automatic prompt, which the authenticator would answer at once, the time it would take.
	await page.waitForTimeout(1000);
	await expect(page).toHaveURL(/\/login$/);

	const tab = await context.newPage();
	await copyCredentials(first, await addVirtualAuthenticator(tab));
	await tab.goto("/login");
	await expect(tab).toHaveURL(/\/home$/);
});

test("an API token is confirmed with a passkey, offered before the password", async ({
	page,
	server,
}) => {
	await setUp(page, server);
	await gotoApp(page, "/settings/keys");
	await page.getByRole("button", { name: "New token" }).click();
	const dialog = page.getByRole("dialog", { name: "New API token" });
	await dialog.getByLabel("Name").fill("with a passkey");
	await dialog.getByRole("button", { name: "Create token" }).click();
	const confirm = confirmDialog(page);
	await expect(
		confirm.getByRole("button", { name: "Use a passkey" }),
	).toBeVisible();
	await confirm.getByRole("button", { name: "Use a passkey" }).click();
	await expect(
		page
			.getByRole("dialog", { name: "Token created" })
			.getByText("This token is shown only once."),
	).toBeVisible();
});

test("Passkey only on the Internet: no password field, and the passkey signs in after the CLI approval", async ({
	browser,
	page,
	server,
}) => {
	const first = await setUp(page, server);
	await setInternet(page, { passkeyOnly: true }, confirmWithPasskey);
	const away = await otherBrowser(browser, server, "internet", first);
	await setTapping(away.authenticator, false);
	await away.page.addInitScript(() => {
		const get = navigator.credentials.get.bind(navigator.credentials);
		navigator.credentials.get = (options) => {
			// a moment later: by then the browser has handed it to the authenticator
			setTimeout(() => {
				document.documentElement.dataset.asked = "yes";
			}, 200);
			return get(options);
		};
	});
	await away.page.goto("/login");
	await expect(away.page.getByText(PASSKEY_RECOVERY)).toBeVisible();
	await expect(away.page.getByLabel("Password", { exact: true })).toHaveCount(
		0,
	);
	// The button ends the prompt the page opened by itself and opens one of its own. That first prompt has to be open before the
	// authenticator taps: it answers a prompt that comes later, and the page signs in without the button.
	await expect(away.page.locator("html")).toHaveAttribute("data-asked", "yes");
	await setTapping(away.authenticator, true);
	await signInWithPasskey(away.page).click();
	await expect(away.page.getByText(RUN_CLI)).toBeVisible();
	await approveNewDevice(server);
	await expect(away.page).toHaveURL(/\/home$/);
	await away.context.close();
});

test("Sign in without password and code: no password anywhere, until `neo passkey only-off`", async ({
	page,
	server,
}) => {
	await setUp(page, server);
	await page.goto("/settings/sign-in");
	await page
		.getByLabel("Sign in without password and code")
		.click({ force: true });
	await confirmWithPasskey(page);
	await expect(
		page.getByLabel("Sign in without password and code"),
	).toBeChecked();

	// The LAN signs in with the passkey only, and says how to get back.
	await signOut(page);
	await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
	await expect(page.getByText(PASSWORDLESS_ON)).toBeVisible();
	await expect(page.getByText(PASSWORDLESS_RECOVERY)).toBeVisible();
	await signInWithPasskey(page).click();
	await expect(page).toHaveURL(/\/home$/);

	// A critical call offers the passkey and no password form.
	await gotoApp(page, "/settings/keys");
	await page.getByRole("button", { name: "New token" }).click();
	const dialog = page.getByRole("dialog", { name: "New API token" });
	await dialog.getByLabel("Name").fill("passwordless");
	await dialog.getByRole("button", { name: "Create token" }).click();
	const confirm = confirmDialog(page);
	await expect(
		confirm.getByRole("button", { name: "Use a passkey" }),
	).toBeVisible();
	await expect(confirm.getByLabel("Password")).toHaveCount(0);
	await confirmWithPasskey(page);
	await page
		.getByRole("dialog", { name: "Token created" })
		.getByRole("button", { name: "Done" })
		.click();

	// The way back is on the NUC.
	await signOut(page);
	neoCli(server, "passkey", "only-off");
	await page.reload();
	// The page still opens with the passkey; the password is a way in again.
	await page.getByRole("button", { name: "Use password instead" }).click();
	await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
	await expect(page.getByText(PASSWORDLESS_ON)).toHaveCount(0);
});

test("Sign in without password and code: turning two-factor off asks for a passkey, not the password and code", async ({
	page,
	server,
}) => {
	await setUp(page, server);
	await enrollTwoFactor(page);
	await page.goto("/settings/sign-in");
	await page
		.getByLabel("Sign in without password and code")
		.click({ force: true });
	await confirmWithPasskey(page);
	await expect(
		page.getByLabel("Sign in without password and code"),
	).toBeChecked();

	await page.getByRole("button", { name: "Turn off…" }).click();
	const off = page.getByRole("dialog", { name: "Turn off two-factor?" });
	// password and code do not sign in here, so the dialog has no field for them
	await expect(off.getByLabel("Password")).toHaveCount(0);
	await expect(off.getByLabel("6-digit code")).toHaveCount(0);
	await off.getByRole("button", { name: "Turn off two-factor" }).click();
	await confirmWithPasskey(page);
	await expect(page.getByText("Two-factor is off")).toBeVisible();
});

test("Ask for the code with a passkey: sign-in and confirm need the code too, and turning two-factor off ends it", async ({
	page,
	server,
}) => {
	await setUp(page, server);
	test.setTimeout(120_000);
	const { secret, codes } = await enrollTwoFactor(page);
	const [first] = codes as [string];
	// A confirm takes a 6-digit code (no recovery code), and a time step counts once: setup used this one.
	let lastStep = Math.floor(Date.now() / STEP_MS);
	const nextCode = async () => {
		const step = lastStep + 1;
		// The server takes the step either side of its own: wait until the next one is in reach.
		while (Math.floor(Date.now() / STEP_MS) < step - 1)
			await new Promise((resolve) => setTimeout(resolve, 500));
		lastStep = step;
		return totpCode(secret, step * STEP_MS);
	};

	await page.goto("/settings/sign-in");
	await page
		.getByLabel("Ask for the code with a passkey")
		.click({ force: true });
	// The switch itself needs no code with the passkey: it was off when it was asked.
	await confirmWithPasskey(page);
	await expect(
		page.getByLabel("Ask for the code with a passkey"),
	).toBeChecked();

	// The passkey signs in, and then the code step.
	await signOut(page);
	await signInWithPasskey(page).click();
	await page.getByLabel("Code", { exact: true }).fill(first);
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page).toHaveURL(/\/home$/);

	// Confirming with the passkey needs the code as well.
	await createToken(page, "with code", async (p) =>
		confirmWithPasskey(p, await nextCode()),
	);

	// Two-factor off: the dialog says the passkeys stop asking too.
	await page.goto("/settings/sign-in");
	await page.getByRole("button", { name: "Turn off…" }).click();
	const off = page.getByRole("dialog", { name: "Turn off two-factor?" });
	await expect(off.getByText(CODE_WITH_PASSKEY_GOES)).toBeVisible();
	await off.getByLabel("Password").fill(PASSWORD);
	await off.getByLabel("6-digit code").fill(await nextCode());
	await off.getByRole("button", { name: "Turn off two-factor" }).click();
	await expect(page.getByText(CODE_WITH_PASSKEY_OFF)).toBeVisible();

	await signOut(page);
	await signInWithPasskey(page).click();
	await expect(page).toHaveURL(/\/home$/);
});

test("a passkey that is not verified (no fingerprint) does not sign in", async ({
	page,
	server,
}) => {
	const authenticator = await setUp(page, server);
	await signOut(page);
	await setUserVerified(authenticator, false);
	await signInWithPasskey(page).click();
	// The browser refuses to answer without verification, or the server refuses the answer: either way, no session.
	await expect(
		page.getByText(new RegExp(`${PASSKEY_FAILED}|${PASSKEY_CANCELLED}`)),
	).toBeVisible();
	await expect(page).toHaveURL(/\/login$/);
});

test("removing the last passkey warns that the password comes back, and the Internet takes it again", async ({
	browser,
	page,
	server,
}) => {
	const first = await setUp(page, server);
	await setInternet(page, { passkeyOnly: true }, confirmWithPasskey);
	const away = await otherBrowser(browser, server, "internet", first);
	await setTapping(away.authenticator, false);
	await away.page.goto("/login");
	await expect(signInWithPasskey(away.page)).toBeVisible();
	await expect(away.page.getByLabel("Password", { exact: true })).toHaveCount(
		0,
	);

	await page.goto("/settings/sign-in");
	await page.getByRole("button", { name: "Remove MacBook Touch ID" }).click();
	const remove = page.getByRole("dialog", { name: "Remove MacBook Touch ID?" });
	await expect(remove.getByText(LAST_WARNING)).toBeVisible();
	await remove
		.getByRole("button", { name: "Remove passkey", exact: true })
		.click();
	await confirmWithPasskey(page);
	await expect(page.getByText("MacBook Touch ID", { exact: true })).toHaveCount(
		0,
	);

	await away.page.reload();
	await expect(away.page.getByLabel("Password", { exact: true })).toBeVisible();
	await away.context.close();
});
