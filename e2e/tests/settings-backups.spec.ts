import { addBackupShare, backUpNow } from "../fixtures/backups.ts";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, firstRunSetupWithNames } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},desktop` } });

test("the repository is created in Storage, the stack schedule is switched on in Settings, a stack is backed up", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await addBackupShare(page);

	// The schedule cannot be switched on before the repository exists.
	await gotoApp(page, "/backups/settings");
	const backups = appFrame(page, "backups");
	const stacks = backups.getByRole("region", { name: "Docker stacks" });
	await expect(
		stacks.getByRole("switch", { name: "Back up stacks on a schedule" }),
	).toBeDisabled();

	// Storage: pick the share and make the repository; the password is shown once.
	await gotoApp(page, "/backups/storage");
	const repository = backups.getByRole("region", { name: "Repository" });
	await repository.getByLabel("Share").selectOption("media");
	await repository.getByRole("button", { name: "Create repository" }).click();
	const password = page.getByRole("dialog", {
		name: "Store the repository password",
	});
	await expect(
		password.getByRole("textbox", { name: "Repository password" }),
	).not.toHaveValue("");
	await expect(password.getByRole("button", { name: "Done" })).toBeDisabled();
	await password.getByRole("checkbox", { name: /I stored it/ }).check();
	await password.getByRole("button", { name: "Done" }).click();
	await expect(password).toHaveCount(0);
	await expect(repository.getByText("Ready", { exact: true })).toBeVisible();

	// The schedule can be switched on now.
	await gotoApp(page, "/backups/settings");
	const toggle = stacks.getByRole("switch", {
		name: "Back up stacks on a schedule",
	});
	await toggle.check({ force: true });
	await stacks.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Docker backup settings saved")).toBeVisible();
	await expect(toggle).toBeChecked();

	// A stack is backed up from its item; the run lands in the Timeline.
	await backUpNow(page, "jellyfin");
	await gotoApp(page, "/backups/timeline");
	const timeline = appFrame(page, "backups").getByTestId("bk-timeline");
	await expect(timeline.getByText("jellyfin").first()).toBeVisible({
		timeout: 30_000,
	});
	await expect(timeline.getByText("Done").first()).toBeVisible();
});

// The old address of the page: links and status items that still say /settings/backups end up in the Backups app, and Settings
// does not open a window (or an app) of its own for it.
test("/settings/backups lands in the Backups app", async ({ page, server }) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await page.goto(`/desktop?open=${encodeURIComponent("/settings/backups")}`);
	const backups = appFrame(page, "backups");
	await expect(backups).toBeVisible();
	await expect(backups.getByTestId("bk-overview")).toBeVisible();
	await expect(appFrame(page, "settings")).toHaveCount(0);
	// no breadcrumb back to Settings and no strip of Settings sections
	await expect(
		backups.getByRole("navigation", { name: "Breadcrumb" }),
	).toHaveCount(0);
	await expect(
		backups.getByRole("tablist", { name: "Settings sections" }),
	).toHaveCount(0);
});

// The three fields of "Keep" sit side by side (or stacked on a phone) without one riding higher than the next.
test.describe("with machine backups on", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES:
				"home,machines,machines.backups,settings,settings.storage,settings.backups,desktop",
		},
	});

	test("the Keep fields of the machine backup defaults line up", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/backups/settings");
		const backups = appFrame(page, "backups");
		const daily = backups.locator("#bk-machines-keep-daily");
		const weekly = backups.locator("#bk-machines-keep-weekly");
		const monthly = backups.locator("#bk-machines-keep-monthly");
		await expect(daily).toBeVisible();
		const top = async (field: typeof daily) =>
			(await field.boundingBox())?.y ?? Number.NaN;
		if (isMobile) {
			// stacked: the same gap between each field and the next
			const gapA = (await top(weekly)) - (await top(daily));
			const gapB = (await top(monthly)) - (await top(weekly));
			expect(Math.abs(gapA - gapB)).toBeLessThanOrEqual(1);
			// and the 16 px of every other stacked form, not the grid's 12 px (G2-2 A2 M-a)
			const fieldOf = (input: typeof daily) =>
				input.locator(
					"xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' field ')][1]",
				);
			const dailyBox = await fieldOf(daily).boundingBox();
			const weeklyBox = await fieldOf(weekly).boundingBox();
			const space =
				(weeklyBox?.y ?? Number.NaN) -
				((dailyBox?.y ?? Number.NaN) + (dailyBox?.height ?? Number.NaN));
			expect(Math.abs(space - 16)).toBeLessThanOrEqual(1);
		} else {
			expect(
				Math.abs((await top(weekly)) - (await top(daily))),
			).toBeLessThanOrEqual(1);
			expect(
				Math.abs((await top(monthly)) - (await top(daily))),
			).toBeLessThanOrEqual(1);
		}
	});
});
