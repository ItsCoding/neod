import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Settings > Updates > neod against the mock host's pretend GitHub (NEO_MOCK_RELEASE_FEED=1): one signed build per channel, signed with
// a key made in memory, and a pretend install that takes NEO_MOCK_UPDATE_MS. Nothing here reaches a real host or the real GitHub.

const BASE = {
	NEO_FEATURES: "home,settings,updates,desktop",
	NEO_MOCK_RELEASE_FEED: "1",
	NEO_MOCK_UPDATE_MS: "1500",
};
const NIGHTLY = "1.1.0-nightly.202701011000.g1234567";

async function openUpdates(
	page: import("@playwright/test").Page,
	server: import("../fixtures/mock-server.ts").MockServer,
) {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/updates");
	const settings = appFrame(page, "settings");
	await expect(
		settings.getByRole("button", { name: "Check now" }),
	).toBeVisible();
	return settings;
}

test.describe("the signed feed", () => {
	test.use({ serverEnv: BASE });

	test("a release is offered, Update now asks, the steps run and it finishes", async ({
		page,
		server,
	}) => {
		const settings = await openUpdates(page, server);
		await settings.getByRole("button", { name: "Check now" }).click();
		await expect(settings.getByText("neod 1.0.0 is available")).toBeVisible();
		await expect(
			settings.getByText(/Signed with neod's release key/),
		).toBeVisible();
		await settings.getByRole("button", { name: "Update now" }).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByRole("textbox")).toHaveCount(0);
		await expect(dialog.getByText(/comes back by itself/)).toBeVisible();
		await dialog.getByRole("button", { name: "Update now" }).click();
		await expect(
			settings.getByRole("list", { name: "Steps of the update" }),
		).toBeVisible();
		await expect(settings.getByText("Update to 1.0.0 finished")).toBeVisible({
			timeout: 30_000,
		});
		await expect(settings.getByText("1.0.0").first()).toBeVisible();
	});

	test("the releases the update skips are listed folded and open on a tap", async ({
		page,
		server,
	}) => {
		const settings = await openUpdates(page, server);
		await settings.getByRole("button", { name: "Check now" }).click();
		await expect(
			settings.getByRole("heading", { name: "Also new since your version" }),
		).toBeVisible();
		const row = settings.locator("details", { hasText: "0.9.0" });
		const whole = row.getByRole("region", { name: "Release notes of 0.9.0" });
		await expect(row.locator("summary")).toContainText(
			"A pretend note for 0.9.0. The file list remembers how it is sorted.",
		);
		await expect(whole).toBeHidden();
		await row.locator("summary").click();
		await expect(whole).toBeVisible();
		await expect(
			whole.getByText("Backups say how long they took"),
		).toBeVisible();
		// the address of a link is text, as in the notes above
		await expect(whole.getByRole("link")).toHaveCount(0);
		await expect(
			settings.locator("details", { hasText: "0.8.0" }),
		).toContainText("Security fixes");
		// nothing runs out of the page's width
		expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
			true,
		);
	});

	test("Nightly offers the nightly build; back on Release neod stays on this version", async ({
		page,
		server,
	}) => {
		const settings = await openUpdates(page, server);
		await settings
			.getByRole("radio", { name: /^Nightly/ })
			.click({ force: true });
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Switch to Nightly" })
			.click();
		await expect(
			settings.getByText(`neod ${NIGHTLY} is available`),
		).toBeVisible();
		await expect(
			settings.getByText(/Signed with the nightly key/),
		).toBeVisible();
		await settings.getByRole("button", { name: "Update now" }).click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Update now" })
			.click();
		await expect(
			settings.getByText(`Update to ${NIGHTLY} finished`),
		).toBeVisible({ timeout: 30_000 });
		// a more stable channel needs no question and never goes back
		await settings
			.getByRole("radio", { name: /^Release/ })
			.click({ force: true });
		await expect(
			settings.getByText("neod stays on this version", { exact: true }),
		).toBeVisible();
		await expect(
			settings.getByText(/because database migrations only go forward/),
		).toBeVisible();
		await expect(
			settings.getByRole("button", { name: "Update now" }),
		).toHaveCount(0);
	});
});

test.describe("an update that does not stay up", () => {
	test.use({ serverEnv: { ...BASE, NEO_MOCK_UPDATE_FAIL: "health" } });

	test("is undone, with the reason and what happened to the data", async ({
		page,
		server,
	}) => {
		const settings = await openUpdates(page, server);
		await settings.getByRole("button", { name: "Check now" }).click();
		await settings.getByRole("button", { name: "Update now" }).click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Update now" })
			.click();
		await expect(settings.getByText("Update to 1.0.0 was undone")).toBeVisible({
			timeout: 30_000,
		});
		await expect(settings.getByText(/health check/).first()).toBeVisible();
		await expect(
			settings.getByText(/database from before the update was put back/),
		).toBeVisible();
	});
});

test.describe("a build with a bad signature", () => {
	test.use({ serverEnv: { ...BASE, NEO_MOCK_UPDATE_FAIL: "signature" } });

	test("is refused in words, shows no notes and cannot be installed", async ({
		page,
		server,
	}) => {
		const settings = await openUpdates(page, server);
		await settings.getByRole("button", { name: "Check now" }).click();
		await expect(
			settings.getByText(/was refused: its signature does not match/),
		).toBeVisible();
		await expect(
			settings.getByRole("region", { name: "Release notes" }),
		).toHaveCount(0);
		await expect(
			settings.getByRole("button", { name: /update now|anyway|install/i }),
		).toHaveCount(0);
	});
});

const fixtures = mkdtempSync(join(tmpdir(), "neo-e2e-update-files-"));

test.describe("a build file", () => {
	test.use({ serverEnv: { ...BASE, NEO_MOCK_UPDATE_FIXTURES: fixtures } });

	test("of a local build is checked, shows who signed it, and waits for the typed version", async ({
		page,
		server,
	}) => {
		const settings = await openUpdates(page, server);
		await settings
			.getByRole("button", { name: "Show the build file form" })
			.click();
		const names = readdirSync(fixtures);
		expect(names).toHaveLength(3);
		await settings
			.getByLabel("Build files")
			.setInputFiles(names.map((name) => join(fixtures, name)));
		await settings.getByRole("button", { name: "Upload and check" }).click();
		await expect(
			settings.getByText(/Ready to install 1\.0\.1-local\./),
		).toBeVisible({ timeout: 30_000 });
		await expect(
			settings.getByText(/Signed on the owner's machine/),
		).toBeVisible();
		await settings
			.getByRole("button", { name: /^Install 1\.0\.1-local/ })
			.click();
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByRole("textbox")).toBeVisible();
		await expect(
			dialog.getByRole("button", { name: "Install update" }),
		).toBeDisabled();
	});
});
