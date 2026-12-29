import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { read } from "../fixtures/data-disk.ts";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// Disk > Drives, the data disks, on the mock host: a disk is set up with its files or erased, goes and comes back, is taken out of
// use, and an encrypted one asks for its recovery key to be written down. Desktop and phone.

const FEATURES =
	"home,machines,docker,terminal,settings,settings.storage,desktop";
/** What is wrong with the disks of the mock host; it reads this file at every look. One per worker. */
const TROUBLES = join(tmpdir(), `neo-e2e-data-disks-${process.pid}`);
const trouble = (line: string) => writeFileSync(TROUBLES, `${line}\n`);
const noTrouble = () => rmSync(TROUBLES, { force: true });

test.beforeEach(noTrouble);
test.afterEach(noTrouble);

const card = (page: Page, name: string): Locator =>
	appFrame(page, "disk")
		.getByRole("region", { name: "Data disks", exact: true })
		.locator(".card")
		.filter({ has: page.locator(".card-title", { hasText: name }) });

/** Whether Home has an item with that id or title: neod looks at the disks every half minute. */
const homeSays = (page: Page, what: string, there: boolean) =>
	expect
		.poll(
			async () =>
				(await read(page, "attention.list")).some(
					(i: { id: string; title: string }) =>
						i.id === what || i.title === what,
				),
			{ timeout: 60_000 },
		)
		.toBe(there);

const openSetUp = async (page: Page) => {
	await gotoApp(page, "/disk/drives");
	await appFrame(page, "disk")
		.getByRole("button", { name: "Set up sdb as data disk" })
		.click();
	return page.getByRole("dialog");
};

test.describe("a server that is not encrypted", () => {
	test.use({
		serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_DATA_DISKS: TROUBLES },
	});

	test("a disk is set up with its files, goes and comes back, and is stopped and used again", async ({
		page,
		server,
	}) => {
		// neod looks at the disks every half minute
		test.setTimeout(150_000);
		await firstRunSetup(page, server);
		const dialog = await openSetUp(page);
		await expect(dialog.getByText("This disk holds files")).toBeVisible();
		await expect(dialog.getByText(/documents, movies/)).toBeVisible();
		await expect(
			dialog.getByRole("radio", { name: /^Keep the files/ }),
		).toBeChecked();
		await dialog.getByRole("button", { name: "Next" }).click();
		await dialog.getByLabel("Name").fill("Archive");
		await expect(dialog.getByTestId("encryption-note")).toContainText(
			"will not be encrypted",
		);
		await dialog.getByRole("button", { name: "Next" }).click();
		await expect(dialog.getByText("Nothing is erased.")).toBeVisible();
		await dialog.getByRole("button", { name: "Use this disk" }).click();
		// no password is asked: nothing is lost
		await expect(
			page.getByRole("dialog", { name: "Archive is ready" }),
		).toBeVisible({ timeout: 30_000 });
		await page.getByRole("button", { name: "Done" }).click();

		const disk = card(page, "Archive");
		await expect(disk.getByText("Connected", { exact: true })).toBeVisible();
		await expect(disk.getByText("Not encrypted")).toBeVisible();
		await expect(
			disk.getByRole("link", { name: "Open in Files" }),
		).toBeVisible();
		// its drive has no second card
		await expect(
			appFrame(page, "disk").getByRole("button", { name: "Format sdb" }),
		).toHaveCount(0);

		// pulled out
		trouble("disk1 missing");
		await expect(disk.getByText("Missing", { exact: true })).toBeVisible({
			timeout: 20_000,
		});
		await expect(disk.getByText(/Check its cable and power/)).toBeVisible();
		// Home says so too, at neod's next look
		await homeSays(page, "data-disk-missing:disk1", true);
		noTrouble();
		// it may have been connected by itself already
		await expect(async () => {
			const look = disk.getByRole("button", { name: "Look again" });
			if (await look.isVisible()) await look.click();
			await expect(disk.getByText("Connected", { exact: true })).toBeVisible({
				timeout: 6_000,
			});
		}).toPass({ timeout: 45_000 });

		await disk.getByRole("button", { name: "Stop using…" }).click();
		const stop = page.getByRole("dialog", { name: "Stop using Archive?" });
		await expect(stop.getByText("Every file stays on the disk.")).toBeVisible();
		await stop.getByRole("button", { name: "Stop using it" }).click();
		await expect(disk.getByText("Stopped", { exact: true })).toBeVisible();
		await disk.getByRole("button", { name: "Use again" }).click();
		await expect(disk.getByText("Connected", { exact: true })).toBeVisible();

		await disk.getByRole("button", { name: "Rename" }).click();
		await page.getByRole("dialog").getByLabel("Name").fill("Films");
		await page.keyboard.press("Enter");
		await expect(card(page, "Films")).toBeVisible();
	});

	test("a disk with errors says so, and is connected again by a stop and a new start", async ({
		page,
		server,
	}) => {
		test.setTimeout(120_000);
		await firstRunSetup(page, server);
		const dialog = await openSetUp(page);
		await dialog.getByRole("button", { name: "Next" }).click();
		await dialog.getByLabel("Name").fill("Archive");
		await dialog.getByRole("button", { name: "Next" }).click();
		await dialog.getByRole("button", { name: "Use this disk" }).click();
		await page
			.getByRole("dialog", { name: "Archive is ready" })
			.getByRole("button", { name: "Done" })
			.click({ timeout: 30_000 });

		trouble("disk1 errors");
		const disk = card(page, "Archive");
		await expect(disk.getByText("Errors", { exact: true })).toBeVisible({
			timeout: 20_000,
		});
		await expect(
			disk.getByText(/The disk had errors, and neod cannot read it now/),
		).toBeVisible();
		await expect(disk.getByText(/Another disk/)).toHaveCount(0);
		await expect(disk.getByRole("button", { name: "Look again" })).toHaveCount(
			0,
		);
		await homeSays(page, "data-disk-errors:disk1", true);
		await disk.getByRole("button", { name: "Stop using…" }).click();
		const stop = page.getByRole("dialog", { name: "Stop using Archive?" });
		await stop.getByRole("button", { name: "Stop using it" }).click();
		await expect(disk.getByText("Stopped", { exact: true })).toBeVisible();
		await expect(disk.getByText(/Every file/)).toHaveCount(0);
		// it is broken: not connected, and no disk that the owner put aside
		await disk.getByRole("button", { name: "Use again" }).click();
		await expect(
			disk.getByText("Not connected", { exact: true }),
		).toBeVisible();
		await expect(disk.getByText(/although it is there/)).toBeVisible();
		await homeSays(page, "data-disk-failed:disk1", true);
		// put aside for now, and asked for once more
		await disk.getByRole("button", { name: "Stop using…" }).click();
		await stop.getByRole("button", { name: "Stop using it" }).click();
		await expect(disk.getByText("Stopped", { exact: true })).toBeVisible();
		await homeSays(page, "data-disk-failed:disk1", false);
		await disk.getByRole("button", { name: "Use again" }).click();
		await expect(
			disk.getByText("Not connected", { exact: true }),
		).toBeVisible();
		noTrouble();
		await disk.getByRole("button", { name: "Look again" }).click();
		await expect(disk.getByText("Connected", { exact: true })).toBeVisible();
	});

	test("a disk with only neod's own things on it is not called one without files", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		trouble("peek things");
		const dialog = await openSetUp(page);
		await expect(
			dialog.getByText(
				"This was a data disk of neod, and its things are still on it",
			),
		).toBeVisible();
		await expect(dialog.getByText(/no files/i)).toHaveCount(0);
		const erase = dialog.getByRole("radio", { name: /^Erase and start empty/ });
		await expect(
			dialog.getByText(/That takes the data of apps and disks of machines too/),
		).toBeVisible();
		await erase.check();
		await dialog.getByRole("button", { name: "Next" }).click();
		await dialog.getByRole("button", { name: "Next" }).click();
		await expect(
			dialog.getByText(
				"What neod kept on it: the data of apps and disks of machines",
			),
		).toBeVisible();
		const act = dialog.getByRole("button", { name: "Erase and use" });
		await dialog.getByRole("checkbox", { name: /I have a copy/ }).check();
		await dialog.getByLabel(/^Type erase sdb/).fill("sdb");
		await expect(act).toBeDisabled();
		await dialog.getByLabel(/^Type erase sdb/).fill("erase sdb");
		await expect(act).toBeEnabled();
	});

	test("files that cannot be kept say why, and the disk is left alone", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		trouble("peek foreign");
		const dialog = await openSetUp(page);
		await expect(
			dialog.getByText(
				"This disk is encrypted, and this server has no key for it",
			),
		).toBeVisible();
		await expect(
			dialog.getByLabel("the command to use it again", { exact: true }),
		).toHaveText("sudo neo disks use-again disk1 /dev/sdb1");
		await expect(
			dialog.getByRole("radio", { name: /^Keep the files/ }),
		).toBeDisabled();
		// erasing is never chosen for the owner
		await expect(
			dialog.getByRole("radio", { name: /^Erase and start empty/ }),
		).not.toBeChecked();
		await expect(dialog.getByRole("button", { name: "Next" })).toBeDisabled();
		await dialog.getByRole("button", { name: "Cancel" }).click();
		expect((await read(page, "disk.data.list")).disks).toEqual([]);
	});
});

test.describe("a server that is encrypted", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_DATA_DISKS: TROUBLES,
			NEO_MOCK_DRIVES: "encrypted",
		},
	});

	test("an erased disk is encrypted, and neod reminds until its recovery key is written down", async ({
		page,
		server,
	}) => {
		test.setTimeout(150_000);
		await firstRunSetup(page, server);
		const dialog = await openSetUp(page);
		await dialog.getByRole("radio", { name: /^Erase and start empty/ }).check();
		await dialog.getByRole("button", { name: "Next" }).click();
		await dialog.getByLabel("Name").fill("Vault");
		await expect(dialog.getByTestId("encryption-note")).toContainText(
			"will be encrypted",
		);
		await dialog.getByRole("button", { name: "Next" }).click();
		await expect(
			dialog.getByRole("list", { name: "What is lost" }),
		).toContainText(/1\.2 TB used in documents/);
		const erase = dialog.getByRole("button", { name: "Erase and use" });
		await dialog.getByLabel("Type erase sdb to confirm").fill("erase sdb");
		await expect(erase).toBeDisabled();
		await dialog.getByRole("checkbox", { name: /I have a copy/ }).check();
		await erase.click();
		const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
		await confirm.getByLabel("Password").fill(PASSWORD);
		await confirm.getByRole("button", { name: "Confirm" }).click();

		const done = page.getByRole("dialog", { name: "Vault is ready" });
		await expect(done).toBeVisible({ timeout: 30_000 });
		await expect(done.getByLabel("the command", { exact: true })).toHaveText(
			"sudo neo disks recovery-key disk1",
		);
		await done.getByRole("button", { name: "Done" }).click();

		// not confirmed: the card and Home remind
		const disk = card(page, "Vault");
		await expect(disk.getByTestId("recovery-key")).toBeVisible();
		await expect(disk.getByText("On the backup share: missing")).toBeVisible();
		await expect(
			disk.getByLabel("the command for the copy", { exact: true }),
		).toHaveText("sudo neo disks header-backup disk1");
		const reminder = "Write down the recovery key of the disk Vault";
		await homeSays(page, reminder, true);
		await gotoApp(page, "/");
		await expect(page.getByText(reminder).first()).toBeVisible({
			timeout: 30_000,
		});

		await gotoApp(page, "/disk/drives");
		await disk.getByRole("button", { name: "I wrote it down" }).click();
		await expect(disk.getByTestId("recovery-key")).toHaveCount(0);
		await expect(
			disk.getByText(/You wrote the recovery key down/),
		).toBeVisible();
		await homeSays(page, reminder, false);
	});
});
