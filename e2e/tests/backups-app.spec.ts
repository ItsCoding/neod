import type { Page } from "@playwright/test";
import {
	addBackupShare,
	backUpNow,
	openItem,
	setUpRepository,
} from "../fixtures/backups.ts";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},machines.backups` },
});

// Set NEO_B3_SHOTS to a folder to keep a screenshot of each view (for looking at, not an assertion).
const SHOTS = process.env.NEO_B3_SHOTS;
const shot = async (page: Page, name: string, isMobile: boolean) => {
	if (SHOTS)
		await page.screenshot({
			path: `${SHOTS}/${name}-${isMobile ? "phone" : "desktop"}.png`,
		});
};

const rowOf = (page: Page, name: string) =>
	appFrame(page, "backups").locator(
		`[data-testid="bk-row"][aria-label^="${name},"]`,
	);

test("the overview: sections, coverage filters and the deep link", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await addBackupShare(page);
	await gotoApp(page, "/backups");
	const frame = appFrame(page, "backups");

	// Nothing was backed up yet: every item sits under Needs attention as "Never backed up", the repository is still to create.
	const attention = frame.getByRole("region", { name: "Needs attention" });
	await expect(attention).toBeVisible();
	for (const name of ["neo", "win11-desktop", "haos", "jellyfin", "immich"])
		await expect(rowOf(page, name)).toBeVisible();
	await expect(rowOf(page, "immich")).toHaveAttribute("data-state", "never");
	await expect(frame.getByRole("region", { name: "Protected" })).toHaveCount(0);
	await expect(
		frame.getByRole("region", { name: "Set up backups" }),
	).toBeVisible();
	await shot(page, "overview-never", isMobile);

	// A click on a state of the coverage card filters; the address says so, and a second click shows everything again.
	const never = frame.getByRole("button", { name: /Never backed up/ });
	await expect(never).toHaveAttribute("aria-pressed", "false");
	await never.click();
	await expect(page).toHaveURL(/filter=never/);
	await expect(never).toHaveAttribute("aria-pressed", "true");
	await never.click();
	await expect(page).not.toHaveURL(/filter=/);

	// The address of a filter opens the filtered view straight away.
	await gotoApp(page, "/backups?filter=never");
	await expect(
		appFrame(page, "backups").getByRole("region", { name: "Never backed up" }),
	).toBeVisible();
	await expect(
		appFrame(page, "backups").getByRole("button", { name: /Never backed up/ }),
	).toHaveAttribute("aria-pressed", "true");
});

test("an item page: the tabs, what is included and the schedule", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await openItem(page, "jellyfin");
	const frame = appFrame(page, "backups");
	const tabs = frame.getByRole("tablist", { name: "Item sections" });
	await expect(tabs.getByRole("tab")).toHaveText([
		"Backups",
		"Browse",
		"What is included",
		"Schedule",
	]);
	await expect(frame.getByText("No backups yet")).toBeVisible();
	await shot(page, "item-backups", isMobile);

	await tabs.getByRole("tab", { name: "What is included" }).click();
	await expect(page).toHaveURL(/\/included/);
	await expect(frame.getByText(/Volumes/i).first()).toBeVisible();
	await shot(page, "item-included", isMobile);

	await tabs.getByRole("tab", { name: "Schedule" }).click();
	await expect(page).toHaveURL(/\/schedule/);
	await shot(page, "item-schedule", isMobile);

	// A machine has no Browse tab.
	await openItem(page, "win11-desktop");
	await expect(
		appFrame(page, "backups")
			.getByRole("tablist", { name: "Item sections" })
			.getByRole("tab", { name: "Browse" }),
	).toHaveCount(0);
});

test("a backup runs, shows up under Protected and in the Timeline with the filters", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await backUpNow(page, "jellyfin");

	await gotoApp(page, "/backups");
	const frame = appFrame(page, "backups");
	// A stack is not scheduled until it is switched on: with a backup in the repository it reads as Off.
	await expect(rowOf(page, "jellyfin")).toHaveAttribute("data-state", "off");
	await rowOf(page, "jellyfin")
		.getByRole("button", { name: "Turn on backups for jellyfin" })
		.click();
	const turnOn = page.getByRole("dialog", { name: "Turn on backups" });
	await turnOn.getByRole("button", { name: "Turn on backups" }).click();
	await expect(rowOf(page, "jellyfin")).toHaveAttribute(
		"data-state",
		"protected",
	);
	await expect(frame.getByRole("region", { name: "Protected" })).toBeVisible();
	await shot(page, "overview-protected", isMobile);

	// Timeline: the run is listed under Today; the kind and result filters narrow it down.
	await gotoApp(page, "/backups/timeline");
	const timeline = frame.getByTestId("bk-timeline");
	await expect(timeline.getByRole("region", { name: "Today" })).toBeVisible();
	await expect(timeline.getByText("jellyfin").first()).toBeVisible();
	await shot(page, "timeline", isMobile);
	await timeline.getByRole("button", { name: /^Machines/ }).click();
	await expect(page).toHaveURL(/kind=machines/);
	await expect(timeline.getByText("No runs match")).toBeVisible();
	await timeline.getByRole("button", { name: /^Docker stacks/ }).click();
	await expect(timeline.getByText("jellyfin").first()).toBeVisible();
	await timeline.getByRole("button", { name: /^Failed/ }).click();
	await expect(timeline.getByText("No runs match")).toBeVisible();
});

test("storage and settings show the repository and the schedules in words", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	const frame = appFrame(page, "backups");
	await expect(frame.getByRole("region", { name: "Repository" })).toBeVisible();
	await expect(frame.getByText("Restoring without neod")).toBeVisible();
	await shot(page, "storage", isMobile);

	await gotoApp(page, "/backups/settings");
	for (const title of ["Machines", "Docker stacks", "neod itself"])
		await expect(frame.getByText(title, { exact: true }).first()).toBeVisible();
	await expect(
		frame.getByRole("region", { name: "Stacks", exact: true }),
	).toBeVisible();
	await shot(page, "settings", isMobile);
});

test("the old addresses end up in the Backups app", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await addBackupShare(page);
	await page.goto("/settings/backups");
	const frame = appFrame(page, "backups");
	await expect(frame).toBeVisible();
	await expect(frame.getByTestId("bk-overview")).toBeVisible();
	await expect(appFrame(page, "settings")).toHaveCount(0);

	// Machines › Backups is a summary that opens the item in Backups.
	await gotoApp(page, "/machines/win11-desktop/backups");
	const machines = appFrame(page, "machines");
	await expect(machines.getByText("Never backed up")).toBeVisible();
	await machines.getByRole("link", { name: "Open in Backups" }).click();
	await expect(
		appFrame(page, "backups").getByRole("tablist", { name: "Item sections" }),
	).toBeVisible();
});
