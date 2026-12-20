import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import {
	backUpNow,
	openItem,
	setUpRepository,
	shot,
} from "../fixtures/backups.ts";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},machines.backups` },
});

const NAME = "example-server";

/** Adds the mock remote server with its documents folder and backs the item up once. */
async function serverWithBackup(page: Page): Promise<void> {
	await gotoApp(page, "/backups");
	const frame = appFrame(page, "backups");
	await frame.getByRole("button", { name: "Add a server" }).first().click();
	const sheet = page.getByRole("dialog", { name: "Add a server" });
	await sheet.getByLabel("Name in neod").fill(NAME);
	await sheet.getByLabel("Address").fill("backup.example.org");
	await sheet.getByLabel("User").fill("backup");
	await sheet.getByRole("button", { name: "Test the connection" }).click();
	await sheet.getByRole("button", { name: "Trust this key and test" }).click();
	await expect(sheet.getByText("Connected as backup")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click();
	await sheet
		.getByRole("checkbox", { name: "Back up /home/backup/documents" })
		.check();
	await sheet.getByRole("button", { name: "Next" }).click();
	await sheet.getByRole("checkbox", { name: /Back up now as well/ }).uncheck();
	await sheet.getByRole("button", { name: "Add the server" }).click();
	await expect(sheet).toHaveCount(0);
	await gotoApp(page, "/backups");
	await backUpNow(page, `${NAME} › Folders`);
	await openItem(page, `${NAME} › Folders`);
}

test("the backup of a server is browsed, a file is downloaded and one file is restored as a copy next to the original", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await serverWithBackup(page);
	const frame = appFrame(page, "backups");

	// the Browse tab starts at the copy of the server's files, named as on the server
	await frame.getByRole("tab", { name: "Browse" }).click();
	const browse = frame.getByTestId("bk-browse");
	await expect(browse).toBeVisible();
	const files = browse.getByTestId("bk-files");
	for (const folder of [/home/, /backup/, /documents/])
		await files.getByRole("button", { name: folder }).click();
	await expect(files.getByText("notes.txt")).toBeVisible();
	await expect(
		browse.getByRole("navigation", { name: "Path" }).getByText("documents"),
	).toBeVisible();
	// the manifest and the other parts of the snapshot are not on offer
	await expect(browse).not.toContainText(".neo-server.json");
	await shot(page, "servers-browse", isMobile);

	// a file downloads as itself
	await files.getByRole("checkbox", { name: "Select notes.txt" }).check();
	const download = page.waitForEvent("download");
	await browse.getByTestId("bk-download").click();
	const saved = await download;
	expect(saved.suggestedFilename()).toBe("notes.txt");
	expect(await readFile(await saved.path(), "utf8")).toBe("notes\n");

	// the picked file goes back to the server as a copy next to the original, the words say what lands where
	await browse.getByTestId("bk-restore-selection").click();
	const sheet = page.getByRole("dialog", { name: `Restore ${NAME} › Folders` });
	await expect(sheet.getByRole("radio", { name: /As a copy/ })).toBeChecked();
	await expect(
		sheet.getByText(/each picked file or folder/i).first(),
	).toBeVisible();
	await expect(sheet.getByText(/SSH user/).first()).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click(); // Where to Changes
	const changes = sheet.getByTestId("bk-changes");
	await expect(changes).toBeVisible();
	await expect(changes.getByText("This is the newest backup.")).toBeVisible();
	await expect(changes).not.toContainText("could not be made");
	await sheet.getByRole("button", { name: "Next" }).click(); // Changes to Confirm
	await expect(sheet.getByLabel(/Type .* to confirm/)).toHaveCount(0);
	await sheet.getByRole("button", { name: "Restore as a copy" }).click();
	await expect(sheet.getByText("The copy is on the server")).toBeVisible({
		timeout: 60_000,
	});
	// the copy is on the server, not in the restore area: no link into Files
	await expect(sheet).toContainText("notes.txt.neo-restored-");
	await expect(
		sheet.getByRole("link", { name: "Open the folder in Files" }),
	).toHaveCount(0);
	await sheet.getByRole("button", { name: "Done" }).click();
	await expect(sheet).toHaveCount(0);
});
