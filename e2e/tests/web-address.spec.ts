import {
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The web address of a machine on the mock host: the gateway is set up in Settings > Names & DNS first, then a name and a
// port are saved in the machine's Publishing tab (Internal address), the route line and the links appear, Verify answers, and removing the
// address takes the links away. The mock's machines have private addresses (dev-debian-01 is 192.168.1.41).
test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,machines,settings,settings.network,gateway,machines.web-address,desktop",
	},
});

test("a machine's web address: save, see the links, verify, remove", async ({
	page,
	server,
}, testInfo) => {
	await firstRunSetup(page, server, { names: "skip" });
	const machines = appFrame(page, "machines");
	const settings = appFrame(page, "settings");

	// Without the gateway the block says where to set it up.
	await gotoApp(page, "/machines/dev-debian-01/publishing");
	await expect(
		machines.getByText(/A web address needs the gateway/),
	).toBeVisible();

	await gotoApp(page, "/settings/names");
	await settings.getByLabel("Base domain").fill("example.test");
	await settings.getByLabel("Cloudflare API token").fill(FAKE_CLOUDFLARE_TOKEN);
	await settings
		.getByRole("button", { name: "Set up names and certificate" })
		.click();
	await expect(settings.getByText("Gateway · Caddy running")).toBeVisible();
	// n-6: the "Caddy running" badge is there from the first page load (Caddy runs on its bootstrap file), so it proves
	// nothing about the save; the Publishing tab then still said the gateway was missing whenever the save was slower than
	// the next goto (the M6 lane saw it on every run that was not first in its worker). Wait for the saved token and the certificate state, which exist only once the
	// names were stored, as network.spec does.
	await expect(
		settings.getByText(`•••• ${FAKE_CLOUDFLARE_TOKEN.slice(-4)}`),
	).toBeVisible();
	await expect(settings.getByText(/Certificate valid/)).toBeVisible({
		timeout: 20_000,
	});

	await gotoApp(page, "/machines/dev-debian-01/publishing");
	await expect(
		machines.getByText(/Off\. The machine is not published on the gateway/),
	).toBeVisible({ timeout: 15_000 });
	await machines.getByRole("button", { name: "Add web address" }).click();

	// A hostile name is refused on the page; nothing is saved.
	await machines.getByLabel("Name", { exact: true }).fill("a.b");
	await expect(
		machines.getByRole("button", { name: "Add web address" }),
	).toBeDisabled();
	await machines.getByLabel("Name", { exact: true }).fill("app");
	await machines.getByLabel("Port").fill("3000");
	await expect(
		machines.getByText("https://app.lab.example.test"),
	).toBeVisible();
	await expect(machines.getByText("192.168.1.41:3000")).toBeVisible();
	await machines.getByRole("button", { name: "Add web address" }).click();

	const open = machines.getByRole("link", { name: "Open", exact: true });
	await expect(open).toHaveAttribute("href", "https://app.lab.example.test");

	// Verify answers with a sentence; nothing listens on the mock's address, so it is a problem report.
	await machines.getByRole("button", { name: "Verify" }).click();
	await expect(machines.locator(".mch-web").getByRole("status")).toContainText(
		/app|answer|refused/,
		{
			timeout: 20_000,
		},
	);

	// Still there after a reload (a fresh load of the shell), and Overview shows it.
	await gotoApp(page, "/machines/dev-debian-01/publishing");
	await expect(
		machines.getByRole("link", { name: "Open", exact: true }),
	).toHaveAttribute("href", "https://app.lab.example.test");
	await gotoApp(page, "/machines/dev-debian-01");
	await expect(
		machines.getByRole("link", { name: "app.lab.example.test" }),
	).toBeVisible();

	// The machine list has the link on desktop (the phone list is cards).
	if (testInfo.project.name === "desktop") {
		await gotoApp(page, "/machines");
		await expect(
			machines.getByRole("link", {
				name: "Open https://app.lab.example.test",
			}),
		).toBeVisible();
	}

	// Remove: the switch goes off and the links are gone.
	await gotoApp(page, "/machines/dev-debian-01/publishing");
	await expect(
		machines.getByText("https://app.lab.example.test").first(),
	).toBeVisible();
	await machines.getByRole("button", { name: "Remove", exact: true }).click();
	// removing asks first, and says the machine's public addresses stay
	const confirm = page.getByRole("dialog", {
		name: "Remove app.lab.example.test?",
	});
	await expect(confirm.getByText(/public addresses stay/)).toBeVisible();
	await confirm.getByRole("button", { name: "Remove address" }).click();
	await expect(
		machines.getByText(/The machine is not published/),
	).toBeVisible();
	await gotoApp(page, "/machines/dev-debian-01");
	await expect(
		machines.getByRole("link", { name: "app.lab.example.test" }),
	).toHaveCount(0);
});
