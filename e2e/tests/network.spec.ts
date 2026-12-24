import {
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Settings > Tailscale and Names & DNS on the mock host: names and token, the certificate, the two DNS modes with Verify, the router
// guides, the public wildcard dialog and the lock card. Desktop and phone.
test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,settings,settings.network,gateway,gateway.lan-dns,desktop",
	},
});

test("Settings > Names & DNS: names, certificate, Tailscale mode, LAN mode, router guide and public wildcard", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server, { names: "skip" });
	await gotoApp(page, "/settings/tailscale");
	const settings = appFrame(page, "settings");

	// Tailscale is read only: the mock host is logged in.
	await expect(settings.getByText("Connected")).toBeVisible();
	await expect(
		settings.getByText("example-tailnet.ts.net").first(),
	).toBeVisible();
	await settings.getByRole("link", { name: "Names & DNS" }).last().click();

	// Names, token, check, configure.
	await settings.getByLabel("Base domain").fill("example.test");
	await settings.getByLabel("Cloudflare API token").fill(FAKE_CLOUDFLARE_TOKEN);
	await settings.getByRole("button", { name: "Test token" }).click();
	await expect(
		settings.getByText("Token works for example.test"),
	).toBeVisible();
	await settings
		.getByRole("button", { name: "Set up names and certificate" })
		.click();
	await expect(settings.getByText("Gateway · Caddy running")).toBeVisible();
	// The token is gone from the page: only its last four characters show.
	await expect(
		settings.getByText(`•••• ${FAKE_CLOUDFLARE_TOKEN.slice(-4)}`),
	).toBeVisible();
	await expect(settings.locator("input[type=password]")).toHaveCount(0);
	await expect(settings.getByText(/Certificate valid/)).toBeVisible({
		timeout: 20_000,
	});

	// Nothing answers yet.
	await expect(settings.getByText("No private DNS is answering")).toBeVisible();

	// Tailscale mode: on, listening, Verify shows the split-DNS failure with the exact steps.
	await settings
		.getByRole("switch", { name: "Tailscale mode" })
		.click({ force: true });
	await expect(settings.getByText("Listening on 100.64.0.7:53")).toBeVisible();
	await expect(settings.getByText("No private DNS is answering")).toHaveCount(
		0,
	);
	const ts = settings.getByRole("region", { name: "Tailscale mode" });
	await ts.getByRole("button", { name: "Verify", exact: true }).click();
	const results = ts.getByRole("list", { name: "Verify results" });
	await expect(results).toContainText("Split DNS from the tailnet");
	await expect(results).toContainText("(fail)");
	await expect(results).toContainText(
		"Tailscale admin console > DNS > Add nameserver > Custom: 100.64.0.7, Restrict to domain: lab.example.test",
	);
	await ts
		.getByRole("button", { name: "Set up split DNS in Tailscale" })
		.click();
	await expect(ts.getByText("Nameserver", { exact: true })).toBeVisible();

	// LAN mode: on, Verify says what the router does, the guide opens on UniFi, the other page is one click away.
	await settings
		.getByRole("switch", { name: "LAN mode" })
		.click({ force: true });
	await expect(
		settings.getByText("Listening on 192.168.1.20:53"),
	).toBeVisible();
	const lan = settings.getByRole("region", { name: "LAN mode" });
	await lan.getByRole("button", { name: "Verify", exact: true }).click();
	await expect(lan.getByRole("list", { name: "Verify results" })).toContainText(
		"The router does not forward lab.example.test to 192.168.1.20.",
	);
	await expect(lan.getByRole("list", { name: "Verify results" })).toContainText(
		"DNS-over-HTTPS",
	);
	await lan.getByRole("button", { name: "Set up your router" }).click();
	await expect(
		lan.getByText("Forward the zone to neod (preferred)"),
	).toBeVisible();
	await expect(lan.getByText(/Forward Domain/).first()).toBeVisible();
	await lan.getByRole("button", { name: "Other router" }).click();
	await expect(
		lan.getByText("Conditional forwarding (preferred)"),
	).toBeVisible();

	// Public wildcard: the dialog says what becomes public; confirming turns the LAN instance off, off turns it back on.
	await lan
		.getByRole("button", { name: "Use a public wildcard instead…" })
		.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("No names are published");
	await expect(dialog).toContainText("*.lab.example.test");
	await dialog.getByRole("button", { name: "Publish the record" }).click();
	await expect(lan.getByText(/Public wildcard on/)).toBeVisible();
	await expect(
		lan.getByText("Off while the public wildcard answers instead"),
	).toBeVisible();
	await lan
		.getByRole("button", { name: "Turn off the public wildcard…" })
		.click();
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Delete the record" })
		.click();
	await expect(lan.getByText(/Public wildcard on/)).toHaveCount(0);
	await expect(
		settings.getByText("Listening on 192.168.1.20:53"),
	).toBeVisible();

	// The lock card is for the HTTPS gateway origin only: this mock page is plain HTTP.
	await expect(
		settings.getByRole("button", { name: "Close the plain address…" }),
	).toHaveCount(0);

	// Home lists Tailscale and the gateway.
	await page.goto("/home");
	const reach = page.getByRole("region", { name: "Reachability" });
	await expect(reach.getByText("100.64.0.7")).toBeVisible();
	await expect(reach.getByText("https://neo.lab.example.test")).toBeVisible();
});
