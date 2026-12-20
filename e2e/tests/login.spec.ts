import { expect, test } from "../fixtures/mock-server.ts";
import {
	approveNewDevice,
	firstRunSetup,
	PASSWORD,
	PRESS_BUTTON,
	signIn,
	signOut,
} from "../fixtures/session.ts";

test("a fresh install opened at / goes to setup, and the setup token creates the owner", async ({
	page,
	server,
}) => {
	await page.goto("/");
	await expect(page).toHaveURL(/\/setup$/);
	await page.getByLabel("Setup token").fill(server.setupToken);
	await page.getByLabel("Admin password", { exact: true }).fill(PASSWORD);
	await page.getByLabel("Confirm password").fill(PASSWORD);
	await page.getByRole("button", { name: "Create admin" }).click();
	// The first browser is a new device: the NUC approves it (the power button, here `neo device approve --button`).
	await expect(page.getByText(PRESS_BUTTON)).toBeVisible();
	await approveNewDevice(server, { button: true });
	await expect(page).toHaveURL(/\/home$/);
	// The owner exists now, so setup is closed: a second owner cannot be created from it.
	await page.context().clearCookies();
	await page.goto("/setup");
	await expect(page).toHaveURL(/\/login$/);
});

test("the setup link from neo setup-token prefills the token", async ({
	page,
	server,
}) => {
	await page.goto(server.setupUrl);
	await expect(page.getByLabel("Setup token")).toHaveValue(server.setupToken);
});

test("logout ends the session and returns to login", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await signOut(page);
	// The session is gone on the server, so home is not reachable any more.
	await page.goto("/home");
	await expect(page).toHaveURL(/\/login$/);
});

test("login with the password reaches home on a browser the NUC knows, without asking again", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await signOut(page);
	// The device cookie is still here: the password alone signs in.
	await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page).toHaveURL(/\/home$/);
});

test("a browser the NUC does not know waits for its approval and signs in once it is approved", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	// Another browser: no device cookie, no session.
	await page.context().clearCookies();
	await signIn(page, server);
});

test("a signed-in visit to /login goes on to the start app instead of showing the form", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/login");
	await expect(page).toHaveURL(/\/home$/);
	await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
});

test("the sign-in screen names the host and the network, and the password has a reveal toggle", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.context().clearCookies();
	await page.goto("/login");
	await expect(
		page.getByRole("heading", { name: "Welcome back" }),
	).toBeVisible();
	await expect(page.getByText("LAN", { exact: true })).toBeVisible();
	await expect(page.getByLabel("Password", { exact: true })).toBeFocused();
	await page.getByLabel("Password", { exact: true }).fill("hunter2");
	await page.getByRole("button", { name: "Show password" }).click();
	await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute(
		"type",
		"text",
	);
});

test("wrong password shows the server message and stays on login", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.context().clearCookies();
	await page.goto("/login");
	await page.getByLabel("Password", { exact: true }).fill("not the password");
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.getByRole("alert")).toHaveText("Invalid credentials");
	await expect(page).toHaveURL(/\/login$/);
});
