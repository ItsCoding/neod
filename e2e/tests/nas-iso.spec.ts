import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,machines,machines.iso-nas,settings,settings.storage,desktop",
	},
});

test("choose the ISO folder on a NAS share, include subfolders, and see the images grouped by folder", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);

	// A share first (Disk, NAS shares); the mock host keeps it as a seeded folder.
	await page.goto("/disk/nas");
	await page.getByRole("button", { name: "Add share" }).first().click();
	const add = page.getByRole("dialog", { name: "Add NAS share" });
	await add.getByLabel("Name").fill("nas");
	await add.getByLabel("Server").fill("192.168.1.20");
	await add.getByLabel("Export path").fill("/volume1/neo");
	await add.getByRole("button", { name: "Add and mount" }).click();
	await expect(add).toHaveCount(0);

	await gotoApp(page, "/machines/library");
	await page.getByRole("button", { name: "Add image" }).first().click();
	const dialog = page.getByRole("dialog", { name: "Add image" });
	await dialog.getByRole("tab", { name: "NAS" }).click();
	await expect(dialog.getByText("No NAS folder set")).toBeVisible();

	await dialog.getByRole("button", { name: "Choose folder" }).click();
	await dialog.getByRole("button", { name: "isos" }).click();
	await dialog.getByRole("button", { name: "Use this folder" }).click();
	await expect(dialog.getByText("nas:/isos")).toBeVisible();
	const top = dialog.getByRole("list", { name: "Images on the NAS" });
	await expect(top.getByText("debian-13.1.0-amd64-netinst.iso")).toBeVisible();
	await expect(dialog.getByText("ubuntu-24.04-live-server.iso")).toHaveCount(0);

	// The subfolder's images appear under their folder once subfolders are included.
	await dialog.getByRole("checkbox", { name: "Include subfolders" }).check();
	const linux = dialog.getByRole("list", { name: "Images on the NAS, linux" });
	await expect(linux.getByText("ubuntu-24.04-live-server.iso")).toBeVisible();
	await expect(linux.getByText("alpine-3.22-x86_64.iso")).toBeVisible();

	await dialog.getByRole("button", { name: "Stop using it" }).click();
	await expect(dialog.getByText("No NAS folder set")).toBeVisible();
});
