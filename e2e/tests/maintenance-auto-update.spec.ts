import { createHash } from "node:crypto";
import type { Page } from "@playwright/test";
import { setUpRepository } from "../fixtures/backups.ts";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Auto-update on the mock host: the jellyfin stack has an update at the mock registry (jellyfin/jellyfin:10.10.3). The server
// ticks every 2 s, the health watch is 5 s, and its zone is UTC so the test can name the time of day.
const FEATURES = `${DOCKER_ONLY},updates,settings.storage,settings.backups,docker.nas,docker.backups`;
const SERVER_ENV = {
	NEO_FEATURES: FEATURES,
	NEO_TEST_AUTOUPDATE_TICK_MS: "2000",
	NEO_TEST_AUTOUPDATE_WATCH_MS: "5000",
	TZ: "UTC",
};

const DAY_MS = 86_400_000;
/** Set-up plus the save take well under this; a slot that is saved after midnight UTC would sit on the previous day. */
const MIDNIGHT_GUARD_MS = 3 * 60_000;

/** How long until the next midnight UTC when it is closer than the guard, else 0 (the schedule takes the minute of now). */
const midnightWaitMs = () => {
	const left = DAY_MS - (Date.now() % DAY_MS);
	return left < MIDNIGHT_GUARD_MS ? left + 2_000 : 0;
};

/** Waits out the last minutes before midnight UTC (`wait`, taken once by the test) so that its slot is saved on the same day. */
async function passMidnightUtc(page: Page, wait: number) {
	if (wait > 0) await page.waitForTimeout(wait);
}

/** The digest the mock registry has for jellyfin/jellyfin:10.10.3, the update the unhealthy-release test applies (the mock host derives it from the tag). */
const BAD_RELEASE_DIGEST = `sha256:${createHash("sha256").update("remote:jellyfin/jellyfin:10.10.3").digest("hex")}`;

/** The image the jellyfin container runs, on the stack page (pinned by the digest it was created from). */
const jellyfinImage = (page: Page) =>
	appFrame(page, "docker").getByText(
		/^jellyfin\/jellyfin@sha256:[a-f0-9]{64}$/,
	);

/** The item row of jellyfin: a table row on desktop, a list row on the phone. */
const jellyfinRow = (page: Page) =>
	appFrame(page, "maintenance")
		.getByTestId("au-row-jellyfin")
		.or(
			appFrame(page, "maintenance").locator(".lrow", { hasText: "jellyfin" }),
		);

/** A share for backups and Docker, the backup target and its repository (as settings-backups.spec.ts does). */
async function setUpDockerBackups(page: Page) {
	await setUpRepository(page);
}

/**
 * Deploys jellyfin once from the page. A seeded revision carries no image digests; a deploy does, and a rollback goes back to the
 * digests of the revision that ran (as it does on a real host).
 */
async function deployJellyfin(page: Page) {
	await gotoApp(page, "/docker/jellyfin/compose");
	const editor = page.getByRole("textbox", {
		name: /\/stacks\/jellyfin\/compose\.yaml$/,
	});
	await expect(editor).toHaveValue(/jellyfin\/jellyfin:10\.10\.3/);
	const text = await editor.inputValue();
	await editor.fill(
		text.replace("expose:\n      - 8096", "expose:\n      - 8097"),
	);
	await page
		.getByRole("button", { name: "Deploy", exact: true })
		.first()
		.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: /^Deploy/ }).click();
	await expect(dialog.getByText(/Deployed as r4/)).toBeVisible({
		timeout: 30_000,
	});
	await dialog
		.getByRole("button", { name: "Close", exact: true })
		.last()
		.click();
}

/** The drawer of jellyfin: mode auto, every day at this minute (UTC), window 30 minutes. */
async function scheduleJellyfinNow(page: Page) {
	await gotoApp(page, "/maintenance/auto-update");
	await jellyfinRow(page).click();
	const drawer = page.getByRole("dialog", { name: "jellyfin" });
	await expect(drawer).toBeVisible();
	await drawer
		.getByTestId("au-ov-mode")
		.getByRole("button", { name: "auto", exact: true })
		.click();
	const schedule = drawer.getByTestId("au-ov-schedule");
	await schedule.getByLabel("Every (days)").fill("1");
	await schedule
		.getByLabel("Time")
		.fill(new Date().toISOString().slice(11, 16));
	await drawer
		.getByTestId("au-ov-windowMinutes")
		.getByLabel("Window (minutes)")
		.fill("30");
	await drawer.getByRole("button", { name: "Save" }).click();
	await expect(page.getByText("jellyfin saved")).toBeVisible();
	return drawer;
}

test.describe("a stack that updates by itself", () => {
	test.use({ serverEnv: SERVER_ENV });

	test("an update inside the window is made, with a safety copy, and the update is gone", async ({
		page,
		server,
	}) => {
		const wait = midnightWaitMs();
		test.setTimeout(120_000 + wait);
		await passMidnightUtc(page, wait);
		await firstRunSetup(page, server);
		await setUpDockerBackups(page);
		await deployJellyfin(page);
		const drawer = await scheduleJellyfinNow(page);
		await drawer.getByRole("button", { name: "Close", exact: true }).click();

		// within about 30 s the tick starts the run and it ends as updated
		const runs = page.getByTestId("au-runs");
		await expect(runs.getByText("Updated", { exact: true })).toBeVisible({
			timeout: 60_000,
		});
		await runs.getByRole("button", { name: /jellyfin/ }).click();
		const body = page.getByTestId("au-run-body");
		await expect(body.getByText(/restic snapshot/)).toBeVisible();
		await expect(body.getByTestId("au-step").first()).toBeVisible();

		// the update is not offered any more
		await gotoApp(page, "/docker/images");
		await appFrame(page, "docker")
			.getByRole("button", { name: "Check for updates" })
			.click();
		await expect(
			appFrame(page, "docker").getByText("Update available for"),
		).toHaveCount(0, {
			timeout: 20_000,
		});
	});
});

test.describe("a bad release", () => {
	test.use({
		serverEnv: {
			...SERVER_ENV,
			NEO_MOCK_UNHEALTHY_IMAGES: "jellyfin/jellyfin:10.10.3",
		},
	});

	test("an unhealthy update is rolled back, the item is held, Home says so, and Release hold clears it", async ({
		page,
		server,
	}) => {
		const wait = midnightWaitMs();
		test.setTimeout(150_000 + wait);
		await passMidnightUtc(page, wait);
		await firstRunSetup(page, server);
		await setUpDockerBackups(page);
		await deployJellyfin(page);
		const drawer = await scheduleJellyfinNow(page);
		await drawer.getByRole("button", { name: "Close", exact: true }).click();

		const row = jellyfinRow(page);
		await expect(
			page.getByTestId("au-runs").getByText("Rolled back", { exact: true }),
		).toBeVisible({ timeout: 90_000 });
		await expect(row.getByText("Held")).toBeVisible();

		// the rollback itself is observable: the container was made again from the digest of the revision that ran before (the
		// deploy ran it by tag, a rollback pins the digest), it runs, and it is not the unhealthy release
		await gotoApp(page, "/docker/jellyfin");
		await expect(appFrame(page, "docker").getByText("all running")).toBeVisible(
			{
				timeout: 20_000,
			},
		);
		await expect(jellyfinImage(page)).toBeVisible();
		// the digest shown is the one of the revision that ran before, not the one of the unhealthy release
		const shown = (await jellyfinImage(page).first().innerText()).trim();
		expect(shown).not.toContain(BAD_RELEASE_DIGEST);
		await expect(appFrame(page, "docker").getByText(/unhealthy/)).toHaveCount(
			0,
		);

		// Home carries an attention item for it. The status line lists three items, the rest are behind "N more".
		await gotoApp(page, "/home");
		const attention = appFrame(page, "home").getByRole("region", {
			name: "Needs attention",
		});
		await expect(attention).toBeVisible({ timeout: 15_000 });
		const more = attention.getByRole("button", { name: /^\d+ more$/ });
		if (await more.isVisible()) await more.click();
		await expect(
			attention.getByText(/Auto-update: jellyfin was rolled back/).first(),
		).toBeVisible({ timeout: 15_000 });

		// the owner releases the hold in the drawer
		await gotoApp(page, "/maintenance/auto-update");
		await jellyfinRow(page).click();
		const again = page.getByRole("dialog", { name: "jellyfin" });
		await again.getByRole("button", { name: "Release hold" }).click();
		await expect(
			again.getByRole("button", { name: "Release hold" }),
		).toHaveCount(0);
		await again.getByRole("button", { name: "Close", exact: true }).click();
		await expect(jellyfinRow(page).getByText("Held")).toHaveCount(0);
	});
});
