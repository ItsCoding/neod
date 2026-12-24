import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, neoCli, PASSWORD } from "../fixtures/session.ts";

// The cover over the desktop: a session that the server ended shows the signed-out sign-in over the windows, which stay mounted
// under a blurred, inert desktop. (There is no lock that keeps the session: "Log out" ends it.)
const PHONE_SKIP = "the cover over the windows is the desktop's";

test("a session that was revoked: the sign-in over the desktop says why, and the live status recovers without a reload", async ({
	page,
	server,
}) => {
	test.skip(test.info().project.name === "phone", PHONE_SKIP);
	// A real host refuses the socket of a revoked session, so the page keeps retrying with a growing delay: the mock host does
	// not, so the test refuses the sockets itself while the session is gone.
	let refuse = false;
	const sockets: { close: () => void }[] = [];
	await page.routeWebSocket(/\/trpc/, (ws) => {
		if (refuse) {
			void ws.close();
			return;
		}
		sockets.push(ws);
		ws.connectToServer();
	});
	await firstRunSetup(page, server);
	await expect(page).toHaveURL(/\/home$/);
	const status = page.getByRole("region", { name: "System status" });
	await expect(status.getByRole("heading")).toHaveText(
		/All systems operational|Needs attention|Checking/,
	);

	// The owner ran `sudo neo sessions revoke`: the socket is gone, and the next call that is made finds out.
	neoCli(server, "sessions", "revoke");
	refuse = true;
	for (const socket of sockets) socket.close();
	// Opening an app in the page (not a reload) makes calls with the dead session. Settings opens on Appearance & Dock, which has
	// all it needs already, so go on to a page that has to ask.
	await page.getByRole("button", { name: "Account menu" }).click();
	await page.getByRole("menuitem", { name: /Settings/ }).click();
	await page.getByRole("link", { name: "Keys & tokens" }).click();
	const cover = page.getByRole("dialog", { name: "Signed out" });
	await expect(cover).toBeVisible();
	await expect(
		cover.getByRole("heading", { name: "Signed out" }),
	).toBeVisible();
	await expect(
		cover.getByText("Your session ended. Sign in to continue."),
	).toBeVisible();
	// The live status behind the cover says why it is silent (the retries are backing off meanwhile: 1 s, 2 s, 4 s, ...).
	// (behind the cover it is out of the accessibility tree, like the rest of the inert desktop)
	await expect(
		page
			.getByRole("region", { name: "System status", includeHidden: true })
			.getByRole("heading", { includeHidden: true }),
	).toHaveText("Signed out");
	await page.waitForTimeout(9_000);

	// Keys typed in the sign-in are its own: the window shortcuts (close, the launcher) do not act behind it.
	const windows = page.locator("section.wm-win");
	const open = await windows.count();
	expect(open).toBeGreaterThan(0);
	await cover.getByLabel("Password", { exact: true }).focus();
	await page.keyboard.press("Alt+Shift+KeyW");
	await page.keyboard.press("ControlOrMeta+KeyK");
	await expect(page.getByRole("dialog")).toHaveCount(1);
	await expect(windows).toHaveCount(open);

	// The same password signs in over the windows; the live connections open at once with the new cookie, not at the next retry.
	refuse = false;
	await cover.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await cover.getByRole("button", { name: "Sign in" }).click();
	await expect(cover).toHaveCount(0);
	await expect(status.getByRole("heading")).toHaveText(
		/All systems operational|Needs attention|Checking/,
		{ timeout: 3_500 },
	);
	await expect(status.getByText("Reconnecting")).toHaveCount(0);
});

test("over an open confirm dialog the sign-in takes the pointer and the keys, and the dialog's password field is out of sight", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/access");
	await page.getByLabel("Docker on Tailscale").selectOption("full");
	await page.getByRole("button", { name: "Save" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password", { exact: true }).fill(PASSWORD);
	// the session ends on the server; the call the dialog makes finds out
	neoCli(server, "sessions", "revoke");
	await confirm.getByRole("button", { name: "Confirm" }).click();
	const cover = page.getByRole("dialog", { name: "Signed out" });
	await expect(cover).toBeVisible();
	// the field below is still in the page, but not there for a password manager to fill
	const below = page.locator('.dlg input[type="password"]');
	await expect(below).toHaveCount(1);
	await expect(below).toBeHidden();
	await cover.getByLabel("Password", { exact: true }).click();
	await page.keyboard.type(PASSWORD);
	await cover.getByRole("button", { name: "Sign in" }).click();
	await expect(cover).toHaveCount(0);
	// the dialog is as it was, and takes the pointer again
	await confirm.getByRole("button", { name: "Cancel" }).click();
	await expect(confirm).toHaveCount(0);
});

test("there is no Lock that keeps the session: the neod menu has none, and Log out ends the session on the server", async ({
	page,
	server,
}) => {
	test.skip(test.info().project.name === "phone", PHONE_SKIP);
	await firstRunSetup(page, server);
	await expect(page).toHaveURL(/\/home$/);
	await page.getByRole("button", { name: "neod menu" }).click();
	await expect(
		page.getByRole("menuitem", { name: "About neod" }),
	).toBeVisible();
	await expect(
		page.getByRole("menuitem", { name: /Lock|Log out/ }),
	).toHaveCount(0);
	await page.keyboard.press("Escape");

	await page.getByRole("button", { name: "Account menu" }).click();
	await page.getByRole("menuitem", { name: /Log out/ }).click();
	await page
		.getByRole("dialog", { name: "Log out of neod?" })
		.getByRole("button", { name: "Log out", exact: true })
		.click();
	await expect(page).toHaveURL(/\/login$/);
	// The session is gone on the server, not only in this tab: a new tab of the same browser has to sign in.
	const fresh = await page.context().newPage();
	await fresh.goto("/home");
	await expect(fresh).toHaveURL(/\/login$/);
});

test("a log out the server did not answer says so and leaves the session as it is; Try again ends it", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await expect(page).toHaveURL(/\/home$/);
	// The connection drops on the way.
	await page.route(/\/trpc\/auth\.logout/, (route) => route.abort());
	const account = page.getByRole("button", { name: "Account menu" });
	if (await account.count()) {
		await account.click();
		await page.getByRole("menuitem", { name: /Log out/ }).click();
	} else {
		await page
			.getByRole("navigation", { name: "Dock" })
			.getByRole("button", { name: "All apps", exact: true })
			.click();
		await page.getByRole("button", { name: "Log out", exact: true }).click();
	}
	await page
		.getByRole("dialog", { name: "Log out of neod?" })
		.getByRole("button", { name: "Log out", exact: true })
		.click();
	const toast = page
		.getByRole("alert")
		.filter({ hasText: "Could not log out" });
	await expect(toast).toBeVisible();
	await expect(toast).toContainText("The session is still open");
	await expect(page).toHaveURL(/\/home$/);
	// Nothing pretends: the session is valid, so a new tab opens the desktop without a sign-in.
	const fresh = await page.context().newPage();
	await fresh.goto("/home");
	await expect(fresh).toHaveURL(/\/home$/);
	await fresh.close();

	await page.unroute(/\/trpc\/auth\.logout/);
	await toast.getByRole("button", { name: "Try again" }).click();
	await expect(page).toHaveURL(/\/login$/);
});
