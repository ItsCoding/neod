import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Activity app on the mock host: a synthetic cgroup tree (one scope per running container and machine of the mock
// drivers) gives it numbers that rise steadily. Rates need two rounds, five seconds apart while a page is open.

const FEATURES = "home,machines,terminal,settings,docker,desktop,activity";
test.use({ serverEnv: { NEO_FEATURES: FEATURES } });

const SECOND_ROUND = { timeout: 25_000 };

test("the Activity app shows the host, who uses what and the System section", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/activity");
	const frame = appFrame(page, "activity");
	const sections = frame.getByRole("navigation", {
		name: "Activity sections",
	});
	await expect(sections.getByRole("link")).toHaveText([
		/^Overview$/,
		/^Processes$/,
		/^Disk use$/,
		/^Hardware$/,
		/^Containers\s*\d*$/,
		/^Machines\s*\d*$/,
		/^System$/,
	]);
	// the host's tiles come with the first round, the ranking with the second
	await expect(
		frame.getByLabel("The host now").getByText("CPU", { exact: true }),
	).toBeVisible(SECOND_ROUND);
	await expect(
		frame.getByRole("list", { name: "Largest users of CPU" }),
	).toBeVisible(SECOND_ROUND);

	await sections.getByRole("link", { name: "System", exact: true }).click();
	await expect(page).toHaveURL(/\/activity\/system$/);
	await expect(frame.getByText("Load", { exact: true })).toBeVisible();
	await expect(
		frame.getByText("Not enough history for a forecast yet").first(),
	).toBeVisible();
	await expect(frame.getByText("No failed units")).toBeVisible();
});

test("the Processes section is reachable and answers from the mock host", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/activity");
	const frame = appFrame(page, "activity");
	const sections = frame.getByRole("navigation", {
		name: "Activity sections",
	});
	await sections.getByRole("link", { name: "Processes", exact: true }).click();
	await expect(page).toHaveURL(/\/activity\/processes$/);
	await expect(
		frame.getByRole("searchbox", { name: "Search processes" }),
	).toBeVisible();
	await expect(frame.getByText("tailscaled").first()).toBeVisible(SECOND_ROUND);
});

test("Containers and Machines list what the mock host runs", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/activity/containers");
	await page
		.getByRole("searchbox", { name: "Search containers" })
		.fill("zzzz-nothing");
	// the numbers arrive with the first rounds; the filter stays, so the list answers once they are there (on a phone it is a list, not a table, so rows cannot be counted)
	await expect(page.getByText("No rows match.")).toBeVisible(SECOND_ROUND);
	await page.goto("/activity/vms");
	await page.getByRole("searchbox").fill("zzzz-nothing");
	await expect(page.getByText("No rows match.")).toBeVisible(SECOND_ROUND);
});

// The Overview is a grid of tiles since the Overview round; the old Activity strip is gone, its numbers are the CPU,
// Memory, Disk I/O and Network tiles, and each of them opens the Activity app.
test("Activity is an app of the shell and Home's CPU tile opens it", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/home");
	const home = appFrame(page, "home");
	const tile = home.getByRole("region", { name: "CPU", exact: true });
	await expect(tile).toBeVisible(SECOND_ROUND);
	// the corner: a tile with rows has links of its own in the middle
	await tile
		.getByRole("link", { name: "Open CPU" })
		.click({ position: { x: 4, y: 4 } });
	await expect(page).toHaveURL(/\/activity\/processes$/);
	await expect(appFrame(page, "activity")).toBeVisible();
});

test("a desktop widget is switched on in the app and shows on the desktop", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	await firstRunSetup(page, server);
	await page.goto("/activity");
	// the switch is drawn before the saved choice is read; a click in between is undone by it, so click until it holds
	const cpu = page.getByRole("switch", { name: "CPU" });
	await expect(async () => {
		await cpu.check({ force: true });
		await expect(cpu).toBeChecked({ timeout: 1000 });
	}).toPass();
	await page.goto("/desktop");
	await expect(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
	await expect(page.getByRole("region", { name: "CPU widget" })).toBeVisible();
	await page.getByRole("button", { name: "Hide the CPU widget" }).click();
	await expect(page.getByRole("region", { name: "CPU widget" })).toHaveCount(0);
});

// ---- the native shell: one Activity window (desktop) or app (phone), its sections as a sidebar or as pills ----

test("Activity in the native shell: the sections are the sidebar of one window, or the pills of the phone", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/activity");
	const frame = appFrame(page, "activity");
	const sections = frame.getByRole("navigation", {
		name: "Activity sections",
	});
	const labels = [
		"Overview",
		"Processes",
		"Hardware",
		"Containers",
		"Machines",
		"System",
	];
	for (const label of labels) {
		await expect(
			sections.getByRole("link", { name: label, exact: false }).first(),
		).toBeVisible();
	}
	// the page draws no strip of tabs of its own, and no header: the title is the window's (or the phone's bar)
	await expect(frame.getByRole("tablist")).toHaveCount(0);
	await expect(
		frame.getByRole("heading", { level: 1, name: "Activity" }),
	).toHaveCount(isMobile ? 1 : 0);
	await expect(
		frame.getByLabel("The host now").getByText("CPU", { exact: true }),
	).toBeVisible(SECOND_ROUND);

	await sections.getByRole("link", { name: "System", exact: true }).click();
	await expect(frame.getByText("No failed units")).toBeVisible();
	if (!isMobile) {
		// still the one Activity window
		await expect(
			page.locator('section.wm-win[data-app="activity"]'),
		).toHaveCount(1);
	}
	// the counts of Containers and Machines come with the first rounds
	await expect(
		sections.getByRole("link", { name: /^Machines\s*\d+$/ }),
	).toBeVisible(SECOND_ROUND);
});

// G3 M-1: the strip centred the current pill by offsetLeft, which is not measured from the strip, so a second change from a strip that was
// already scrolled landed off by the scroll. Each current pill must lie inside the strip, going out and back.
test("the phone's pill strip brings the current pill into view after each change, from a strip that is already scrolled", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "the pills are the phone's");
	await firstRunSetup(page, server);
	await gotoApp(page, "/activity");
	const frame = appFrame(page, "activity");
	const sections = frame.getByRole("navigation", {
		name: "Activity sections",
	});
	for (const label of ["Hardware", "System", "Processes"]) {
		await sections.getByRole("link", { name: label, exact: true }).click();
		const pill = sections.locator('a[aria-current="page"]');
		await expect(pill).toHaveText(label);
		await expect(async () => {
			const strip = await sections.boundingBox();
			const box = await pill.boundingBox();
			if (!strip || !box) throw new Error("no layout yet");
			expect(box.x).toBeGreaterThanOrEqual(strip.x - 1);
			expect(box.x + box.width).toBeLessThanOrEqual(strip.x + strip.width + 1);
		}).toPass({ timeout: 3_000 });
	}
});

test("a row of Machines opens its breakdown screen, which has a way to the machine's own page and a way back", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/activity/vms");
	const frame = appFrame(page, "activity");
	const row = frame.locator('[data-href^="/activity/vms/"]').first();
	await expect(row).toBeVisible(SECOND_ROUND);
	const name = (await row.getAttribute("data-href"))?.split("/").pop() ?? "";
	await row.click({ position: { x: 4, y: 4 } });
	await expect(
		frame.getByRole("heading", { level: 1, name: decodeURIComponent(name) }),
	).toBeVisible();
	await expect(frame.getByText("Share of the host")).toBeVisible();
	await expect(
		frame.getByRole("link", { name: "Open in Machines" }),
	).toHaveAttribute("href", `/machines/${name}`);
	// back goes up to the Machines tab
	if (isMobile) {
		// the bar names the app of the screen above (the Machines tab is a section of Activity)
		await frame.getByRole("button", { name: "Back to Activity" }).click();
	} else {
		await frame.locator("a.hero-back").click();
	}
	await expect(
		frame.getByRole("searchbox", { name: "Search machines" }),
	).toBeVisible();
});
