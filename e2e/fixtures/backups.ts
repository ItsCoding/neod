import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { appFrame, gotoApp } from "./native.ts";

/** A NAS share meant for backups and Docker (Disk, NAS shares); the mock host keeps it as a folder. */
export async function addBackupShare(page: Page, name = "media") {
	await gotoApp(page, "/disk/nas");
	await appFrame(page, "disk")
		.getByRole("button", { name: "Add share" })
		.first()
		.click();
	const add = page.getByRole("dialog", { name: "Add NAS share" });
	await add.getByLabel("Name").fill(name);
	await add.getByLabel("Server").fill("192.168.1.20");
	await add.getByLabel("Export path").fill("/volume1/neo");
	await add.getByRole("checkbox", { name: "Backups" }).check();
	await add.getByRole("checkbox", { name: "Docker" }).check();
	await add.getByRole("button", { name: "Add and mount" }).click();
	await expect(add).toHaveCount(0);
}

/** The repository on that share (Backups, Storage): the password is shown once and stored. Leaves the page on Storage. */
export async function createRepository(page: Page, share = "media") {
	await gotoApp(page, "/backups/storage");
	const storage = appFrame(page, "backups");
	await storage.getByLabel("Share").selectOption(share);
	await storage.getByRole("button", { name: "Create repository" }).click();
	const password = page.getByRole("dialog", {
		name: "Store the repository password",
	});
	await password.getByRole("checkbox", { name: /I stored it/ }).check();
	await password.getByRole("button", { name: "Done" }).click();
	await expect(password).toHaveCount(0);
	await expect(storage.getByText("Ready", { exact: true })).toBeVisible();
}

/** A share and the repository on it. */
export async function setUpRepository(page: Page) {
	await addBackupShare(page);
	await createRepository(page);
}

/** Opens the page of an item from the Overview, by its name. */
export async function openItem(page: Page, name: string) {
	await gotoApp(page, "/backups");
	const frame = appFrame(page, "backups");
	await frame.getByRole("link", { name, exact: true }).first().click();
	await expect(
		frame.getByRole("tablist", { name: "Item sections" }),
	).toBeVisible();
}

/** Backs the item up now from its page and waits for the job to end. */
export async function backUpNow(page: Page, name: string) {
	await openItem(page, name);
	const frame = appFrame(page, "backups");
	await frame.getByRole("button", { name: "Back up now" }).first().click();
	const run = page.getByRole("dialog", { name: "Back up now" });
	await run.getByRole("button", { name: "Back up", exact: true }).click();
	await expect(run.getByText("The backup is ready")).toBeVisible({
		timeout: 60_000,
	});
	await run.getByRole("button", { name: "Done" }).click();
	await expect(run).toHaveCount(0);
}

/**
 * One action of the newest backup on the open item's Backups tab: a button of the row on a desktop, an entry of the row's action
 * sheet on a phone ("Restore", "Verify" or "Delete").
 */
export async function pointAction(
	page: Page,
	action: "Restore" | "Verify" | "Delete",
	isMobile: boolean,
) {
	const frame = appFrame(page, "backups");
	if (!isMobile) {
		await frame
			.getByRole("button", { name: new RegExp(`^${action} the backup of`) })
			.first()
			.click();
		return;
	}
	await frame
		.getByRole("button", { name: /^Actions for the backup of/ })
		.first()
		.click();
	await page
		.getByRole("dialog", { name: /^Actions for the backup of/ })
		.getByRole("button", { name: new RegExp(`^${action}`) })
		.click();
}

/** With NEO_B3_SHOTS set to a folder, keeps a screenshot of the page there (for looking at, not an assertion). */
export async function shot(page: Page, name: string, isMobile: boolean) {
	const folder = process.env.NEO_B3_SHOTS;
	if (folder)
		await page.screenshot({
			path: `${folder}/${name}-${isMobile ? "phone" : "desktop"}.png`,
		});
}
