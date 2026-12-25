import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// Who gets in at a public address behind Cloudflare Access, on the mock host (fake Cloudflare zone example.test).
test.use({
	serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},app-login` },
});

test("a public name behind Access shows who gets in and can tell its app", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);

	// The tunnel and the Access team, then one public name of a stack behind Access.
	await gotoApp(page, "/settings/cloudflare");
	await page.getByRole("button", { name: "Add token…" }).click();
	await page.getByLabel("New API token").fill(FAKE_CLOUDFLARE_TOKEN);
	await page.getByRole("button", { name: "Verify and save" }).click();
	await expect(page.getByText("5 of 5 granted")).toBeVisible();
	await page.getByLabel("Tunnel name").fill("neo-pub");
	await page.getByRole("button", { name: "Create tunnel" }).click();
	await expect(page.getByText("neo-pub", { exact: true })).toBeVisible();
	const access = page.getByRole("region", {
		name: "Zero Trust and default Access policy",
	});
	await access.getByLabel("Team name").fill("neo-test");
	await access.getByLabel("Add an allowed email").fill("me@example.org");
	await access.getByRole("button", { name: "Add", exact: true }).click();
	await access.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Access policy saved")).toBeVisible();
	const methods = access.getByRole("group", { name: "Default login methods" });
	await methods.getByRole("checkbox", { name: /Authentik/ }).check();
	await access.getByRole("button", { name: "Save login methods" }).click();
	await expect(page.getByText("Login methods saved")).toBeVisible();

	await gotoApp(page, "/docker/jellyfin/publishing");
	await page.getByRole("button", { name: "Publish via tunnel" }).click();
	const add = page.getByRole("dialog", { name: "Add public address" });
	await add.getByLabel("Subdomain").fill("media");
	await add
		.getByRole("textbox", { name: "E-mail address" })
		.fill("me@example.org");
	await add.getByRole("button", { name: "Add", exact: true }).click();
	await add.getByRole("button", { name: "Add address" }).click();
	await expect(add).toHaveCount(0);

	await page
		.getByRole("button", { name: "Who gets in at media.example.test" })
		.click();
	const who = page.getByRole("dialog", { name: "Who gets in" });
	await expect(who.getByText("Behind Cloudflare Access")).toBeVisible();
	await expect(
		who.getByText(
			"Let in. An app that is told who signed in sees them marked as “external”.",
		),
	).toBeVisible();
	await who.locator("label", { hasText: "Tell the app who signed in" }).click();
	// neod has no file of what this stack publishes on the mock host, so it asks for the owner's word first
	await who
		.locator("label", { hasText: "reachable only through this address" })
		.click();
	await who.getByRole("button", { name: "Tell the app" }).click();
	await expect(
		who.getByRole("switch", { name: "Tell the app who signed in" }),
	).toBeChecked();
	await expect(
		who.getByText("external (also for you and your guests)"),
	).toBeVisible();
	await who.getByRole("button", { name: "Close", exact: true }).last().click();
	await expect(page.getByText("App learns who")).toBeVisible();
});
