import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Network > Devices on the mock host (the scripted LAN of packages/host/src/mock/lan.ts): the devices it finds, adding one by MAC
// address, the sleeping Gaming PC that a magic packet brings up after 3 s, and the old Activity address. Both projects.
test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,desktop,activity",
	},
});

const GAMING_PC = "00:11:22:00:00:01";

test("devices of the mock LAN, add a device by MAC, wake the sleeping PC", async ({
	page,
	server,
}) => {
	test.setTimeout(180_000);
	await firstRunSetup(page, server);
	await gotoApp(page, "/network/devices");
	const net = appFrame(page, "network");

	// the first round of discovery finds the scripted hosts (the table shows the MAC, the phone's list the address)
	await expect(net.getByText("192.168.1.20").first()).toBeVisible({
		timeout: 30_000,
	});
	await expect(net.getByText("192.168.1.248").first()).toBeVisible();
	// the sleeping PC has not been seen: it is not in the list yet
	await expect(net.getByText("192.168.1.31")).toHaveCount(0);

	// add "Test box" by MAC address
	const add = async (name: string, mac: string) => {
		await net.getByRole("button", { name: "Add device" }).first().click();
		const dialog = page.getByRole("dialog", { name: "Add a device" });
		await dialog.getByLabel("Name").fill(name);
		await dialog.getByLabel("MAC address").fill(mac);
		await dialog.getByRole("button", { name: "Add device" }).click();
		await expect(dialog).toHaveCount(0);
	};
	await add("Test box", "02:00:00:00:00:99");
	await expect(net.getByText("Test box").first()).toBeVisible();

	// a MAC address that is not a device's is refused in the dialog
	await net.getByRole("button", { name: "Add device" }).first().click();
	const dialog = page.getByRole("dialog", { name: "Add a device" });
	await dialog.getByLabel("Name").fill("Bad");
	await dialog.getByLabel("MAC address").fill("not a mac");
	await dialog.getByRole("button", { name: "Add device" }).click();
	await expect(
		dialog.getByText("That is not the MAC address of a device"),
	).toBeVisible();
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toHaveCount(0);

	// the sleeping PC is added by hand, opened, and woken
	await add("Gaming PC", GAMING_PC);
	await net.getByText("Gaming PC").first().click();
	await expect(net.getByRole("heading", { name: "Gaming PC" })).toBeVisible();
	await expect(net.getByText("Offline")).toBeVisible();
	await net.getByRole("button", { name: "Wake Gaming PC" }).click();
	// a device that was never seen has no address to wait on: neo says the packet went out, and the next round of discovery
	// (the mock PC answers ARP 3 s after the packet) finds it online. "Waiting for an answer…" and "Awake after N s" belong to a
	// device with an address: the component tests cover them.
	await expect(net.getByText(/Wake-up packet sent/)).toBeVisible();
	await expect(net.getByText("Online", { exact: true })).toBeVisible({
		timeout: 120_000,
	});
	await expect(net.getByText("Awake", { exact: true })).toBeVisible();
});

test("the old Activity address /activity/connectivity lands on Network > Connectivity", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/activity/connectivity");
	await expect(appFrame(page, "network")).toBeVisible();
	await expect(
		appFrame(page, "network").getByRole("region", { name: "Internet status" }),
	).toBeVisible({ timeout: 20_000 });
	await expect(page).toHaveURL(/\/network\/connectivity/);
});

test("Pin shows Pinned at once, before the server has answered, and keeps it", async ({
	page,
	server,
}) => {
	test.setTimeout(120_000);
	await firstRunSetup(page, server);
	await gotoApp(page, "/network/devices");
	const net = appFrame(page, "network");
	await expect(net.getByText("192.168.1.20").first()).toBeVisible({
		timeout: 30_000,
	});
	await net.getByText("192.168.1.20").first().click();
	await expect(
		net.getByRole("button", { name: "Pin", exact: true }),
	).toBeVisible();

	// the server answers the change only after 3 s: the screen must not wait for it
	await page.route("**/trpc/lan.update*", async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 3_000));
		await route.continue().catch(() => {});
	});
	await net.getByRole("button", { name: "Pin", exact: true }).click();
	const pinned = net.getByRole("button", { name: "Pinned", exact: true });
	await expect(pinned).toBeVisible({ timeout: 1_500 });
	await expect(pinned).toHaveAttribute("aria-pressed", "true");
	// and it stays pinned when the server has answered and the lists are read again
	await page.waitForTimeout(4_500);
	await expect(pinned).toBeVisible();
});

test("the network map paints after a reload from the cache, before the server answers", async ({
	page,
	server,
}) => {
	test.setTimeout(120_000);
	await firstRunSetup(page, server);
	await gotoApp(page, "/network");
	const map = appFrame(page, "network").getByRole("group", {
		name: "Network map",
	});
	await expect(map).toBeVisible({ timeout: 30_000 });
	// the cache is written at most once a second
	await page.waitForFunction(() =>
		Object.entries(sessionStorage).some(
			([key, value]) =>
				key.startsWith("neo-query-cache:v1:") && value.includes('"topology"'),
		),
	);

	const SLOW_MS = 8_000;
	await page.route("**/trpc/**", async (route) => {
		const procedures = new URL(route.request().url()).pathname
			.replace(/^\/trpc\//, "")
			.split(",");
		if (procedures.every((name) => name === "auth.me")) {
			await route.continue();
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
		await route.continue().catch(() => {});
	});
	await page.reload();
	await expect(
		appFrame(page, "network").getByRole("group", { name: "Network map" }),
	).toBeVisible({ timeout: SLOW_MS / 2 });
});
