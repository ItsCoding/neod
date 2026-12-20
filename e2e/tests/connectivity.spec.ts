import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The connectivity monitor on the mock host: the real server (tRPC router, the monitor's timer, its tables) with probes
// answered by the mock (no packet leaves the machine). Network > Automation edits the list; the desktop's menu bar
// shows the dot and the popover.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,desktop,activity",
	},
});

test("Network > Automation lists the standard checks, refuses a forbidden host and adds a LAN check", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/network/automation");
	// the section's title: a heading in the window, the navigation bar's title on the phone
	await expect(
		page
			.getByRole("heading", { name: "Automation" })
			.or(page.locator("header.nx-nav").getByText("Automation"))
			.first(),
	).toBeVisible();
	await expect(page.getByText("9 of 30")).toBeVisible();
	await expect(page.getByText("Cloudflare 1.1.1.1").first()).toBeVisible();

	// A host that is this machine is refused by the server, and the dialog says why.
	await page.getByRole("button", { name: "Add a check" }).click();
	const dialog = page.getByRole("dialog", { name: "Add a check" });
	await dialog.getByLabel("Name", { exact: true }).fill("Myself");
	await dialog.getByLabel("Host name or IPv4 address").fill("127.0.0.1");
	await dialog.getByRole("button", { name: "Add", exact: true }).click();
	await expect(dialog.getByText(/loopback/)).toBeVisible();

	// A LAN device is fine; Test says what the probe saw before anything is saved.
	await dialog.getByLabel("Name", { exact: true }).fill("NAS web");
	await dialog.getByLabel("What to check").selectOption("tcp");
	await dialog.getByLabel("Host name or IPv4 address").fill("192.168.1.20");
	await dialog.getByLabel("Port").fill("443");
	await dialog.getByLabel("Counts toward").selectOption("network");
	await dialog.getByRole("button", { name: "Test" }).click();
	await expect(dialog.getByText(/Answered in/)).toBeVisible();
	await dialog.getByRole("button", { name: "Add", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	await expect(page.getByText("10 of 30")).toBeVisible();
	await expect(page.getByText("NAS web").first()).toBeVisible();
});

test("the Connectivity section follows the width of its window: the checks sit beside the chart only in a wide one", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/network/connectivity");
	const frame = appFrame(page, "network");
	await expect(
		frame.getByRole("region", { name: "Internet status" }),
	).toBeVisible({ timeout: 20_000 });
	const columns = () =>
		frame
			.locator(".cn-split")
			.first()
			.evaluate(
				(el) => getComputedStyle(el).gridTemplateColumns.split(" ").length,
			);
	// a window's first size, and a phone, are narrower than the 960 px of page the two columns need
	expect(await columns()).toBe(1);
	if (isMobile) return;
	await page
		.getByRole("region", { name: "Network", exact: true })
		.and(page.locator("section.wm-win"))
		.getByRole("button", { name: "Maximize" })
		.click();
	await expect(async () => expect(await columns()).toBe(2)).toPass();
});

test("the old Activity address and Settings > Connectivity lead to the Network app", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/activity/connectivity");
	const frame = appFrame(page, "network");
	await expect(
		frame.getByRole("region", { name: "Internet status" }),
	).toBeVisible({ timeout: 20_000 });
	// the old Settings address redirects to Network > Automation
	await page.goto("/settings/connectivity");
	await expect(page.getByRole("button", { name: "Add a check" })).toBeVisible();
});

test("the desktop's menu bar shows the internet dot and a popover", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	await firstRunSetup(page, server);
	await page.goto("/desktop");
	const dot = page.getByRole("button", { name: "Internet online" });
	await expect(dot).toBeVisible({ timeout: 20_000 });
	await dot.click();
	const menu = page.getByRole("menu", { name: "Internet online" });
	await expect(menu.getByText("Internet", { exact: true })).toBeVisible();
	await expect(menu.getByText(/Uptime today/)).toBeVisible();
});

test("a check switch shows its new value at once and is off until the server has answered", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/network/automation");
	const sw = page
		.getByRole("switch", { name: "Cloudflare 1.1.1.1 switched on" })
		.first();
	await expect(sw).toBeChecked();

	await page.route("**/trpc/connectivity.targets.update*", async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		await route.continue().catch(() => {});
	});
	await sw.click({ force: true });
	await expect(sw).not.toBeChecked({ timeout: 1_500 });
	await expect(sw).toBeDisabled();
	await expect(sw).toBeEnabled({ timeout: 10_000 });
	await expect(sw).not.toBeChecked();
});
