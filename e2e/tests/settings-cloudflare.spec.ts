import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_READONLY_TOKEN,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// Settings > Cloudflare on the mock host with the fake Cloudflare API (zone example.test).
test.use({ serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},desktop` } });

test("settings cloudflare token rotate and panel publishing gate reason", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await gotoApp(page, "/settings/cloudflare");
	const settings = appFrame(page, "settings");
	// the page's own title heads it in the window; the phone's navigation bar shows it
	await expect(
		settings
			.getByRole("heading", { name: "Cloudflare", level: 1 })
			.or(page.locator(".nx-nav-t").filter({ hasText: "Cloudflare" }))
			.first(),
	).toBeVisible();

	// No token yet: the page asks for one, and the panel cannot be published.
	await settings.getByRole("button", { name: "Add token…" }).click();
	const dialog = page.getByRole("dialog");
	const field = dialog.getByLabel("New API token");
	await expect(field).toHaveAttribute("type", "password");
	// A token that cannot edit DNS is accepted, with the missing permission named.
	await field.fill(FAKE_CLOUDFLARE_READONLY_TOKEN);
	await dialog.getByRole("button", { name: "Verify and save" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(settings.getByText("One permission is missing")).toBeVisible();
	await expect(
		settings.getByText("“Zone > DNS: Edit”", { exact: false }),
	).toBeVisible();
	// Only the last four characters of the token are ever on the page.
	await expect(
		settings.getByText(`•••• ${FAKE_CLOUDFLARE_READONLY_TOKEN.slice(-4)}`),
	).toBeVisible();
	await expect(page.locator("body")).not.toContainText(
		FAKE_CLOUDFLARE_READONLY_TOKEN,
	);

	// Rotate to a token with every permission: the banner goes.
	await settings.getByRole("button", { name: "Rotate token…" }).click();
	await page.getByLabel("New API token").fill(FAKE_CLOUDFLARE_TOKEN);
	await page.getByRole("button", { name: "Verify and save" }).click();
	await expect(settings.getByText("5 of 5 granted")).toBeVisible();
	await expect(settings.getByText("One permission is missing")).toHaveCount(0);
	await expect(
		settings.getByText(`•••• ${FAKE_CLOUDFLARE_TOKEN.slice(-4)}`),
	).toBeVisible();
	await expect(page.locator("body")).not.toContainText(FAKE_CLOUDFLARE_TOKEN);

	// The login methods are read from the account: Entra ID, Authentik (OIDC) and the One-time PIN, nothing about Google/GitHub.
	const methods = settings.getByRole("group", {
		name: "Default login methods",
	});
	await expect(
		methods.getByRole("checkbox", { name: /Authentik/ }),
	).toBeVisible();
	await expect(
		methods.getByRole("checkbox", { name: /Microsoft Entra ID/ }),
	).toBeVisible();
	await expect(
		methods.getByRole("checkbox", { name: /One-time PIN/ }),
	).toBeVisible();
	await expect(page.locator("body")).not.toContainText(
		"Google: not configured",
	);
	await expect(settings.getByRole("button", { name: "Refresh" })).toBeVisible();

	// The tunnel is made from the token.
	await settings.getByLabel("Tunnel name").fill("neo-e2e");
	await settings.getByRole("button", { name: "Create tunnel" }).click();
	await expect(settings.getByText("neo-e2e", { exact: true })).toBeVisible();

	// Publishing the panel is refused until Access is set up, and the page says why.
	const panel = settings.getByRole("region", { name: "Panel publishing" });
	await expect(
		panel.getByText(/Set up Cloudflare Access|Not possible yet/).first(),
	).toBeVisible();
	await expect(
		panel.getByRole("button", { name: "Publish the panel…" }),
	).toBeDisabled();
	await expect(panel.getByText("The terminal becomes reachable")).toBeVisible();
});
