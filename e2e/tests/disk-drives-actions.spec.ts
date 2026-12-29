import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// Disk > Drives, the drive operations on the mock host (D2): mount a USB stick, open it in Files, eject it; format it with the typed
// phrase (`erase sdc`: the stick is not empty) and the sign-in; partition it into two. Both projects (desktop and phone). The mock host keeps the state of its drives
// for the life of the server, so every test starts its own server with the stick plugged in (`NEO_MOCK_DRIVES=usb`).
const FEATURES =
	"home,machines,docker,terminal,settings,settings.storage,desktop";

test.use({ serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_DRIVES: "usb" } });

const stickCard = (page: Page): Locator =>
	appFrame(page, "disk")
		.locator(".card")
		.filter({ hasText: "SanDisk Ultra Fit" });

/** Answers the "Confirm it's you" dialog when the call asks for it (a fresh session may already count as signed in). */
async function confirmIfAsked(page: Page) {
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	try {
		await confirm.waitFor({ state: "visible", timeout: 3000 });
	} catch {
		return;
	}
	await confirm.getByLabel("Password").fill(PASSWORD);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	await expect(confirm).toHaveCount(0);
}

test("mount the stick, open it in Files, unmount it and eject it", async ({
	page,
	server,
}, testInfo) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk/drives");
	const stick = stickCard(page);
	await expect(stick.getByText("Can be changed")).toBeVisible();
	await expect(
		stick.getByRole("button", { name: "Format sdc", exact: true }),
	).toBeVisible();

	await stick.getByRole("button", { name: "Mount sdc1" }).click();
	await expect(
		page.getByText("Mounted sdc1 at /media/neo/TRAVEL"),
	).toBeVisible();
	// mounted: locked for Format, with the way into the files
	await expect(
		stick.getByText("A partition is mounted at /media/neo/TRAVEL").first(),
	).toBeVisible();
	await expect(
		stick.getByRole("button", { name: "Format sdc", exact: true }),
	).toHaveCount(0);
	await expect(
		stick.getByRole("button", { name: "Unmount sdc1" }),
	).toBeVisible();

	// Open in Files: the folder of the drive is a place and opens
	await stick.getByRole("link", { name: "Open in Files" }).click();
	const files = appFrame(page, "files");
	await expect(files).toBeVisible();
	// a wide window lists the place in its sidebar
	if (testInfo.project.name === "desktop")
		await expect(
			files
				.getByRole("navigation", { name: "Places" })
				.getByRole("button", { name: "TRAVEL", exact: true }),
		).toBeVisible();
	await expect(files.getByText("This folder is empty")).toBeVisible();

	// back to Disk: unmount, mount again, eject
	await gotoApp(page, "/disk/drives");
	await stickCard(page).getByRole("button", { name: "Unmount sdc1" }).click();
	await expect(page.getByText("Unmounted sdc1")).toBeVisible();
	await expect(
		stickCard(page).getByRole("button", { name: "Mount sdc1" }),
	).toBeVisible();
	await stickCard(page).getByRole("button", { name: "Mount sdc1" }).click();
	await expect(
		stickCard(page).getByRole("button", { name: "Eject sdc", exact: true }),
	).toBeVisible();
	await stickCard(page)
		.getByRole("button", { name: "Eject sdc", exact: true })
		.click();
	await expect(
		page.getByText(/Safe to unplug SanDisk Ultra Fit/),
	).toBeVisible();
	// the stick is gone: no card
	await expect(stickCard(page)).toHaveCount(0);
});

test("format the stick: the typed phrase, the sign-in, and what is erased", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk/drives");
	await stickCard(page)
		.getByRole("button", { name: "Format sdc", exact: true })
		.click();
	const dialog = page.getByRole("dialog", { name: /Format sdc/ });
	await expect(dialog.getByText("Everything on it is erased")).toBeVisible();
	await expect(
		dialog.getByRole("list", { name: "What is erased" }).getByText(/TRAVEL/),
	).toBeVisible();
	const format = dialog.getByRole("button", { name: "Format", exact: true });
	await expect(format).toBeDisabled();
	await dialog.getByLabel("File system").selectOption("ext4");
	await dialog.getByLabel(/^Label/).fill("backup");
	// there are files on it, so its name alone is not enough, and the dialog says why
	const typed = dialog.getByLabel("Type erase sdc to confirm");
	await expect(
		dialog.getByText(
			"This drive is not empty, so write erase before its name.",
		),
	).toBeVisible();
	for (const wrong of ["sdc", "erase sdb"]) {
		await typed.fill(wrong);
		await expect(format).toBeDisabled();
	}
	await typed.fill("erase sdc");
	await expect(format).toBeEnabled();
	await format.click();
	await confirmIfAsked(page);
	await expect(page.getByText("Formatted sdc as ext4 (backup)")).toBeVisible();
	await expect(dialog).toHaveCount(0);
	// the page shows the new file system and label
	const stick = stickCard(page);
	await expect(stick.getByText("backup")).toBeVisible();
	await expect(stick.getByRole("cell", { name: "ext4" })).toBeVisible();
});

test("partition the stick into two", async ({ page, server }) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk/drives");
	await stickCard(page)
		.getByRole("button", { name: "Partition sdc", exact: true })
		.click();
	const dialog = page.getByRole("dialog", { name: /Partition sdc/ });
	await expect(
		dialog.getByText("Everything on the drive is erased"),
	).toBeVisible();
	const go = dialog.getByRole("button", { name: "Partition", exact: true });
	await expect(go).toBeDisabled();
	await dialog.locator("#part-size-0").fill("10");
	await dialog.locator("#part-fs-0").selectOption("ext4");
	await dialog.locator("#part-label-0").fill("files");
	await dialog.locator("#part-label-1").fill("SHARE");
	await expect(dialog.getByText("The rest: 22 GB")).toBeVisible();
	await dialog.getByLabel("Type erase sdc to confirm").fill("sdc");
	await expect(go).toBeDisabled();
	await dialog.getByLabel("Type erase sdc to confirm").fill("erase sdc");
	await expect(go).toBeEnabled();
	await go.click();
	await confirmIfAsked(page);
	await expect(
		page.getByText("Partitioned sdc into 2 partitions"),
	).toBeVisible();
	await expect(dialog).toHaveCount(0);
	const table = stickCard(page).getByRole("table", {
		name: /^Partitions of SanDisk/,
	});
	await expect(table.getByRole("row")).toHaveCount(3);
	await expect(table.getByText("sdc1")).toBeVisible();
	await expect(table.getByText("sdc2")).toBeVisible();
	await expect(table.getByText("files")).toBeVisible();
	await expect(table.getByText("SHARE")).toBeVisible();
});

test("a system drive offers no button", async ({ page, server }) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk/drives");
	const nvme = appFrame(page, "disk")
		.locator(".card")
		.filter({ hasText: "Samsung SSD 970" });
	await expect(nvme.getByText("Holds the system")).toBeVisible();
	// looking at its health is all there is to do; neod first asks the drives a moment after it starts
	await expect(nvme.getByRole("button")).toHaveText(["Health details"], {
		timeout: 15_000,
	});
});
