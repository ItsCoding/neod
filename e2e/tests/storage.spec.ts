import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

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
	await expect(
		browse.getByRole("navigation", { name: "Path" }).getByRole("button"),
	).toHaveText(["/mnt/neo/nas", "isos"]);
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

test("give a share the neod role with a display name, then see it under Where things are", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk/nas");
	const settings = appFrame(page, "disk");
	await settings.getByRole("button", { name: "Add share" }).first().click();
	const add = page.getByRole("dialog", { name: "Add NAS share" });
	await add.getByLabel("Name").fill("nas");
	await add.getByLabel("Server").fill("192.168.1.20");
	await add.getByLabel("Export path").fill("/volume1/neo");
	await add.getByRole("button", { name: "Test", exact: true }).click();
	await expect(add.getByText("The share works")).toBeVisible();
	await add.getByRole("button", { name: "Add and mount" }).click();
	await expect(add).toHaveCount(0);

	// the role and the display name: the card shows both
	await settings.getByRole("button", { name: "Name and role" }).click();
	const role = page.getByRole("dialog", { name: "Name and role of nas" });
	await role.getByRole("radio", { name: /^neod's share/ }).check();
	await role.getByLabel("Display name").fill("neo");
	await role.getByRole("button", { name: "Save", exact: true }).click();
	// the layout is a critical setting: the password is asked first
	await confirmWithPassword(page);
	await expect(role).toHaveCount(0);
	await expect(settings.getByText("neod's share").first()).toBeVisible();
	await expect(settings.getByText(/^neo · nas · mounted at/)).toBeVisible();

	// Where things are: the box folder card names the share by its display name, and the folder is still empty
	await gotoApp(page, "/disk/where");
	const where = appFrame(page, "disk");
	await expect(
		where.getByRole("heading", { level: 3, name: "neod" }),
	).toBeVisible();
	await expect(where.getByText(/^neo · /)).toBeVisible();
	await expect(where.getByLabel("Folder name")).toBeEnabled();
});
