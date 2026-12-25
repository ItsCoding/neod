import {
	expect,
	FAKE_CLOUDFLARE_READONLY_TOKEN,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import {
	approveNewDevice,
	firstRunSetup,
	PASSWORD,
	PRESS_BUTTON,
} from "../fixtures/session.ts";

// The names step of first-run setup on the mock host: a fake Cloudflare API knows the zone example.test, and the mock
// certificate arrives one second after Caddy is configured.
test.use({
	serverEnv: {
		NEO_FEATURES: "home,settings,settings.network,gateway,gateway.lan-dns",
	},
});

test("setup asks for the names after the password and sets up the certificate", async ({
	page,
	server,
}) => {
	await page.goto("/");
	await expect(page).toHaveURL(/\/setup$/);
	await page.getByLabel("Setup token").fill(server.setupToken);
	await page.getByLabel("Admin password", { exact: true }).fill(PASSWORD);
	await page.getByLabel("Confirm password").fill(PASSWORD);
	await page.getByRole("button", { name: "Create admin" }).click();
	// The first browser is a device like any other: the NUC approves it before the names step.
	await expect(page.getByText(PRESS_BUTTON)).toBeVisible();
	await approveNewDevice(server, { button: true });
	await expect(
		page.getByRole("heading", { name: "Names and certificate" }),
	).toBeVisible();

	await page.getByLabel("Base domain").fill("example.test");
	// A token that cannot edit DNS is refused by the check, with the sentence the owner can act on.
	await page
		.getByLabel("Cloudflare API token")
		.fill(FAKE_CLOUDFLARE_READONLY_TOKEN);
	await page.getByRole("button", { name: "Test token" }).click();
	await expect(
		page.getByText("The token cannot edit DNS records in example.test"),
	).toBeVisible();

	await page.getByLabel("Cloudflare API token").fill(FAKE_CLOUDFLARE_TOKEN);
	await page.getByRole("button", { name: "Test token" }).click();
	await expect(page.getByText("Token works for example.test")).toBeVisible();
	await page
		.getByRole("button", { name: "Set up names and certificate" })
		.click();
	await expect(page).toHaveURL(/\/home$/);

	// Home lists the gateway; the certificate turns valid by itself.
	const reach = page.getByRole("region", { name: "Reachability" });
	await expect(reach.getByText("https://neo.lab.example.test")).toBeVisible();
	await expect(reach.getByText(/Certificate valid/)).toBeVisible({
		timeout: 20_000,
	});
});

test("setup can be skipped: a plain-HTTP warning, and Settings > Names & DNS offers the set-up later", async ({
	page,
	server,
}) => {
	await page.goto("/");
	await page.getByLabel("Setup token").fill(server.setupToken);
	await page.getByLabel("Admin password", { exact: true }).fill(PASSWORD);
	await page.getByLabel("Confirm password").fill(PASSWORD);
	await page.getByRole("button", { name: "Create admin" }).click();
	// The first browser is a device like any other: the NUC approves it before the names step.
	await expect(page.getByText(PRESS_BUTTON)).toBeVisible();
	await approveNewDevice(server, { button: true });
	await expect(
		page.getByRole("heading", { name: "Names and certificate" }),
	).toBeVisible();
	await expect(page.getByText("Plain HTTP, no certificate")).toHaveCount(0);
	await page.getByLabel(/Set up later in Settings/).check();
	await expect(page.getByText("Plain HTTP, no certificate")).toBeVisible();
	await page.getByRole("button", { name: "Continue without names" }).click();
	await expect(page).toHaveURL(/\/home$/);

	const reach = page.getByRole("region", { name: "Reachability" });
	await expect(
		reach.getByText("Set up in Settings › Names & DNS"),
	).toBeVisible();
	await page.goto("/settings/names");
	await expect(
		page.getByRole("button", { name: "Set up names and certificate" }),
	).toBeVisible();
});

test("firstRunSetup helper can skip the names step", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server, { names: "skip" });
	await expect(page).toHaveURL(/\/home$/);
});
