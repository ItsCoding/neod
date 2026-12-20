import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// Publishing on the mock host: the gateway names (fake Cloudflare zone example.test) and the tunnel with Access.
test.use({ serverEnv: { NEO_FEATURES: DOCKER_FEATURES } });

test("publish internal address and add a tunnel hostname with Access", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);

	// The tunnel and the Access team come first (Settings > Cloudflare).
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
	// The account has Entra ID, Authentik and the One-time PIN: nothing is chosen for names until the owner picks.
	const methods = access.getByRole("group", { name: "Default login methods" });
	await methods.getByRole("checkbox", { name: /Authentik/ }).check();
	await methods.getByRole("checkbox", { name: /Microsoft Entra ID/ }).check();
	await access.getByRole("button", { name: "Save login methods" }).click();
	await expect(page.getByText("Login methods saved")).toBeVisible();

	// The private name: a stack has none until the owner adds one (the dialog suggests the stack's own name).
	await gotoApp(page, "/docker/jellyfin/publishing");
	await page.getByRole("button", { name: "Add internal name" }).click();
	const internal = page.getByRole("dialog", { name: "Add internal name" });
	await expect(internal.getByLabel("Name")).toHaveValue("jellyfin");
	await internal.getByRole("button", { name: "Add name" }).click();
	await expect(internal).toHaveCount(0);
	const reachable = page.getByRole("switch", {
		name: "Reachable on the private network",
	});
	await expect(
		page.getByText("jellyfin.lab.example.test").first(),
	).toBeVisible();
	await expect(reachable).toBeChecked();

	// Off and on again: the server holds the choice, a reload shows the same.
	await page
		.locator("label", { hasText: "Reachable on the private network" })
		.last()
		.click();
	await expect(reachable).not.toBeChecked();
	// a reload shows the server's choice (the phone resumes an app at its root: open the screen again)
	await gotoApp(page, "/docker/jellyfin/publishing");
	await expect(reachable).not.toBeChecked();
	await page
		.locator("label", { hasText: "Reachable on the private network" })
		.last()
		.click();
	await expect(reachable).toBeChecked();

	// A tunnel hostname behind Cloudflare Access.
	await page.getByRole("button", { name: "Publish via tunnel" }).click();
	const dialog = page.getByRole("dialog", { name: "Add public address" });
	await dialog.getByLabel("Subdomain").fill("media");
	await expect(dialog.getByText("Cloudflare Access").first()).toBeVisible();
	await dialog
		.getByRole("textbox", { name: "E-mail address" })
		.fill("me@example.org");
	await dialog.getByRole("button", { name: "Add", exact: true }).click();
	await dialog.getByRole("button", { name: "Add address" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(page.getByText("media.example.test").first()).toBeVisible();

	// The hostname shows in Settings > Cloudflare, read-only, with a link back to the Publishing tab.
	await gotoApp(page, "/settings/cloudflare");
	const mirror = page.getByRole("region", { name: "Public hostnames" });
	await expect(mirror.getByText("media.example.test")).toBeVisible();
	await expect(mirror.getByText("Read-only", { exact: true })).toBeVisible();
});
