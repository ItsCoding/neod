import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: DOCKER_FEATURES } });

test("volumes create NFS volume on the media mount", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);

	// A share Docker may use (Disk > NAS shares, purpose Docker); the mock host keeps it as a folder.
	await gotoApp(page, "/disk/nas");
	await page.getByRole("button", { name: "Add share" }).first().click();
	const add = page.getByRole("dialog", { name: "Add NAS share" });
	await add.getByLabel("Name").fill("media");
	await add.getByLabel("Server").fill("192.168.1.20");
	await add.getByLabel("Export path").fill("/volume1/neo");
	await add.getByRole("checkbox", { name: "Docker" }).check();
	await add.getByRole("button", { name: "Add and mount" }).click();
	await expect(add).toHaveCount(0);

	await gotoApp(page, "/docker/volumes");
	await page.getByRole("button", { name: "New volume" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Name").fill("shared_media");
	await dialog.getByLabel("Driver").selectOption("nfs");
	await expect(dialog.getByLabel("Share")).toHaveValue("media");
	// A volume lives in a folder below the share, never on its root.
	await dialog.getByRole("button", { name: "backups", exact: true }).click();
	await dialog.getByRole("button", { name: "Create volume" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(
		page
			.getByRole("row", { name: /shared_media/ })
			.or(page.locator(".lrow", { hasText: "shared_media" }))
			.first(),
	).toBeVisible();
});
