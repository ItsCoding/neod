import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Hardware tab of the Activity app on the mock host: 12 threads on 6 cores, one package temperature (Tctl), RAPL power from
// the mock helper, a GPU, one disk and one NFS share. Rates need two readings and the watts three, five seconds apart while a
// page is open; the "Live" range draws them as they arrive, so no minute of saved history has to pass.

const FEATURES = "home,settings,activity";
test.use({ serverEnv: { NEO_FEATURES: FEATURES } });

const READINGS = { timeout: 30_000 };

test("the Hardware section opens, lists the 12 threads grouped by core and draws a chart", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/activity");
	const sections = appFrame(page, "activity").getByRole("navigation", {
		name: "Activity sections",
	});
	await expect(sections.getByRole("link")).toHaveText([
		"Overview",
		"Processes",
		"Disk use",
		"Hardware",
		"System",
	]);
	await sections.getByRole("link", { name: "Hardware", exact: true }).click();
	await expect(page).toHaveURL(/\/activity\/hardware$/);

	await expect(page.getByRole("heading", { name: /^Core \d$/ })).toHaveCount(
		6,
		READINGS,
	);
	await expect(
		page.getByRole("checkbox", { name: /^Show thread \d+ in the charts$/ }),
	).toHaveCount(12);
	await expect(
		page.getByLabel("CPU usage: Average over time").locator("svg path.ch-ln"),
	).toBeVisible(READINGS);
	await expect(
		page.getByLabel("Package temperature: Tctl over time"),
	).toBeVisible(READINGS);
	await expect(page.getByText("Warning level 90 °C")).toBeVisible();
});

test("in the native shell the jump chips scroll the long Hardware page to a section", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/activity/hardware");
	const frame = appFrame(page, "activity");
	const chips = frame.getByRole("navigation", { name: "Jump to a section" });
	await expect(chips.getByRole("button")).toHaveText([
		"CPU",
		"Power",
		"GPU",
		"Memory",
		"Disk and shares",
		"Network",
	]);
	const memory = frame.locator("#hw-memory");
	await expect(memory).toBeAttached(READINGS);
	await chips.getByRole("button", { name: "Memory" }).click();
	// the section is scrolled into the view of its window (or the phone's screen)
	await expect(async () => {
		const box = await memory.boundingBox();
		const view = page.viewportSize();
		expect(box).not.toBeNull();
		expect((box?.y ?? 9999) < (view?.height ?? 0) * 0.5).toBe(true);
	}).toPass();
	await chips.getByRole("button", { name: "Network" }).click();
	await expect(frame.locator("#hw-network")).toBeInViewport();
});

test("the page says why there is no per-core temperature", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/activity/hardware");
	await expect(
		page.getByText(
			/This CPU reports one package temperature \(Tctl\) and no per-core value/,
		),
	).toBeVisible(READINGS);
});

test("GPU, memory, disk, share and network sections show the mock host's numbers", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/activity/hardware");
	await expect(page.getByRole("region", { name: "Disk sda" })).toBeVisible(
		READINGS,
	);
	await expect(
		page.getByRole("region", { name: "Share movies" }),
	).toBeVisible();
	await expect(page.getByText("Video memory", { exact: true })).toBeVisible();
	await expect(page.getByText("Swap in", { exact: true })).toBeVisible();
	await expect(page.getByText("Conntrack", { exact: true })).toBeVisible();
	await expect(page.getByRole("alert")).toHaveCount(0);
});

test("the Overview carries the CPU temperature and power tiles", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/activity");
	const tiles = page.getByLabel("The host now");
	await expect(tiles.getByText("CPU temperature")).toBeVisible(READINGS);
	await expect(tiles.getByText("CPU power")).toBeVisible(READINGS);
});

test("the cost line appears after a price is set under Hardware settings", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/activity/hardware");
	const activity = appFrame(page, "activity");
	// the watts need three readings; without a price there is a hint and no cost line
	await expect(activity.getByText("Energy, the last 5 minutes")).toBeVisible();
	await expect(activity.getByText("needs two readings")).toHaveCount(
		0,
		READINGS,
	);
	await expect(
		activity.getByRole("button", { name: "Hardware settings" }),
	).toBeVisible();
	await expect(activity.getByText(/^Cost /)).toHaveCount(0);

	await activity.getByLabel("Price per kWh").fill("0.30");
	await activity.getByLabel("Currency label").fill("EUR");
	await activity.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Price saved")).toBeVisible();

	await gotoApp(page, "/activity/hardware");
	await expect(activity.getByText(/^Cost .* EUR$/)).toBeVisible(READINGS);
	await expect(
		// the price card's own description says the same words, so only the cost line's note matches exactly
		activity.getByText("CPU package only, not the machine at the wall", {
			exact: true,
		}),
	).toBeVisible();
	await expect(
		activity.getByRole("button", { name: "Hardware settings" }),
	).toHaveCount(0);
});
