import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,settings,settings.storage,desktop",
	},
});

test("add a NAS share, test it, unmount and mount it, and browse its folders", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk/nas");
	const settings = appFrame(page, "disk");
	await expect(settings.getByText("No NAS share yet")).toBeVisible();

	await settings.getByRole("button", { name: "Add share" }).first().click();
	const dialog = page.getByRole("dialog", { name: "Add NAS share" });
	await dialog.getByLabel("Name").fill("nas");
	await dialog.getByLabel("Server").fill("192.168.1.20");
	await dialog.getByLabel("Export path").fill("/volume1/neo");
	await expect(dialog.getByLabel("NFS version")).toHaveValue("3");
	await dialog.getByRole("button", { name: "Test", exact: true }).click();
	await expect(dialog.getByText("The share works")).toBeVisible();
	await dialog.getByRole("button", { name: "Add and mount" }).click();
	await expect(dialog).toHaveCount(0);

	const card = settings.getByText("192.168.1.20:/volume1/neo").first();
	await expect(card).toBeVisible();
	await expect(
		settings.getByText("Mounted", { exact: true }).first(),
	).toBeVisible();

	await settings.getByRole("button", { name: "Unmount" }).click();
	await expect(
		settings.getByRole("button", { name: "Mount", exact: true }),
	).toBeVisible();
	await settings.getByRole("button", { name: "Mount", exact: true }).click();
	await expect(settings.getByRole("button", { name: "Unmount" })).toBeVisible();

	await settings.getByRole("button", { name: "Browse" }).click();
	const browse = page.getByRole("dialog", { name: "Browse nas" });
	await browse.getByRole("button", { name: "isos" }).click();
	await expect(browse.getByText("/mnt/neo/nas/isos")).toBeVisible();
	await expect(
		browse.getByText("debian-13.1.0-amd64-netinst.iso"),
	).toBeVisible();
	await browse.getByRole("button", { name: "linux" }).click();
	await expect(browse.getByText("ubuntu-24.04-live-server.iso")).toBeVisible();
	await browse
		.getByRole("button", { name: "Close", exact: true })
		.first()
		.click();
	await expect(browse).toHaveCount(0);
});
