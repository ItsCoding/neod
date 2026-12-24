import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// Settings > Keys & tokens > API tokens against the real server on the mock host: make a token (a critical call: the owner confirms with the password), see the token and the command once, revoke it, and (desktop) call /mcp with a token and find the call in
// the Calls dialog. `/mcp` needs the Assistant's tools, so the feature `assistant` is on. Both projects unless a test says otherwise.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,desktop,assistant",
	},
});

const TOKEN = /^neo_[a-z2-7]{52}$/;

/** Makes a token through the dialog and returns it; closes the dialog the way the owner does. */
async function createToken(page: Page, name: string): Promise<string> {
	const settings = appFrame(page, "settings");
	await settings.getByRole("button", { name: "New token" }).click();
	const dialog = page.getByRole("dialog", { name: "New API token" });
	await dialog.getByLabel("Name").fill(name);
	await dialog.getByRole("button", { name: "Create token" }).click();
	// Creating a token is a critical call: it asks for the password first.
	await confirmWithPassword(page);
	const shown = page.getByRole("dialog", { name: "Token created" });
	await expect(shown.getByText("This token is shown only once.")).toBeVisible();
	const field = shown.getByLabel("Token", { exact: true });
	await expect(field).toHaveValue(TOKEN);
	const token = await field.inputValue();
	await expect(shown.getByLabel("Command", { exact: true })).toHaveValue(
		new RegExp(
			`^claude mcp add --transport http neod https://[^/ ]+/mcp --header "Authorization: Bearer ${token}"$`,
		),
	);
	await shown.getByRole("button", { name: "Done" }).click();
	await expect(shown).toHaveCount(0);
	return token;
}

/** Opens the row menu of the token `name` and picks an item (a menu on the desktop, an action sheet of buttons on the phone). */
async function pickFromRow(
	page: Page,
	isMobile: boolean,
	name: string,
	item: string,
) {
	const settings = appFrame(page, "settings");
	const row = settings.locator("tr, .lrow").filter({ hasText: name }).first();
	await row.getByRole("button", { name: /^More actions for/ }).click();
	await page
		.getByRole(isMobile ? "button" : "menuitem", { name: item })
		.click();
}

test("make a token, see it once, close the dialog, revoke it", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/keys");
	const settings = appFrame(page, "settings");
	await expect(settings.getByText("No API tokens")).toBeVisible();

	const token = await createToken(page, "e2e-laptop");
	await expect(settings.getByText("e2e-laptop").first()).toBeVisible();
	await expect(settings.getByText(/neo_[a-z2-7]{8}…/).first()).toBeVisible();
	await expect(settings.getByText("No API tokens")).toHaveCount(0);
	// the token is nowhere on the page any more
	await expect(page.locator("body")).not.toContainText(token);
	expect(
		await page
			.locator("input")
			.evaluateAll(
				(els, value) =>
					els.some((el) => (el as HTMLInputElement).value.includes(value)),
				token,
			),
	).toBe(false);

	await pickFromRow(page, Boolean(isMobile), "e2e-laptop", "Revoke…");
	const confirm = page.getByRole("dialog", { name: "Revoke e2e-laptop?" });
	await expect(confirm).toBeVisible();
	await confirm.getByRole("button", { name: "Revoke token" }).click();
	await expect(confirm).toHaveCount(0);
	await expect(settings.getByText("Revoked").first()).toBeVisible();
});

test("desktop: a call to /mcp with the token is in the Calls dialog, and a revoked token is refused", async ({
	page,
	server,
	request,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "the call comes from the test, not the device");
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/keys");
	const token = await createToken(page, "e2e-mcp");

	// The e2e server is reached directly, with no Caddy in front: the test sets the header Caddy would set for the panel's own name.
	const mcp = (bearer: string) =>
		request.post(`${server.baseURL}/mcp`, {
			headers: {
				"x-neo-listener": "internal",
				authorization: `Bearer ${bearer}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			data: {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "machines_list", arguments: {} },
			},
		});
	const answer = await mcp(token);
	expect(answer.status()).toBe(200);
	const body = (await answer.json()) as {
		result: { isError?: boolean; content: { text: string }[] };
	};
	expect(body.result.isError ?? false).toBe(false);

	await pickFromRow(page, false, "e2e-mcp", "View calls");
	const calls = page.getByRole("dialog", { name: "Calls of e2e-mcp" });
	await expect(calls.getByText("machines_list").first()).toBeVisible();
	await expect(calls.getByText("Ran").first()).toBeVisible();
	await calls.getByRole("button", { name: "Close" }).first().click();
	await expect(calls).toHaveCount(0);

	await pickFromRow(page, false, "e2e-mcp", "Revoke…");
	await page
		.getByRole("dialog", { name: "Revoke e2e-mcp?" })
		.getByRole("button", { name: "Revoke token" })
		.click();
	await expect(
		appFrame(page, "settings").getByText("Revoked").first(),
	).toBeVisible();
	expect((await mcp(token)).status()).toBe(401);
});
