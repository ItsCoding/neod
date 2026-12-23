import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import {
	backUpNow,
	openItem,
	pointAction,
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

/** Where the host folders of the specs are made: inside Playwright's output folder, away from the server's data folder. */
const HOST_FOLDERS = join(
	fileURLToPath(new URL("../test-results", import.meta.url)),
	"host-folders",
);

/** Opens the restore sheet of the newest backup of the open item. */
async function openRestore(page: Page, name: string, isMobile: boolean) {
	await expect(
		appFrame(page, "backups").getByTestId("bk-point").first(),
	).toBeVisible();
	await pointAction(page, "Restore", isMobile);
	const sheet = page.getByRole("dialog", { name: `Restore ${name}` });
	await expect(sheet).toBeVisible();
	return sheet;
}

test("a stack is restored as a copy: no typed name, the original is not touched", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await backUpNow(page, "jellyfin");
	await openItem(page, "jellyfin");
	const sheet = await openRestore(page, "jellyfin", isMobile);

	// Backup, What, Where: the newest backup, the whole stack, a copy.
	await sheet.getByRole("button", { name: "Next" }).click();
	await expect(sheet.getByText("The whole stack")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click();
	await expect(sheet.getByRole("radio", { name: /As a copy/ })).toBeChecked();
	await sheet.getByRole("button", { name: "Next" }).click();
	// Changes: how the backup differs from the newest one and from the data now
	await expect(sheet.getByTestId("bk-changes")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click();

	// Confirm: a copy changes nothing that exists, so no name is typed.
	await expect(
		sheet.getByText("Nothing that exists now is changed."),
	).toBeVisible();
	await expect(sheet.getByLabel(/Type jellyfin to confirm/)).toHaveCount(0);
	await sheet.getByRole("button", { name: "Restore as a copy" }).click();
	await expect(sheet.getByText("The copy is ready")).toBeVisible({
		timeout: 60_000,
	});
	await sheet.getByRole("button", { name: "Done" }).click();
	await expect(sheet).toHaveCount(0);
});

test("a machine is restored over itself only with its typed name, and the safety copy is on", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	// haos is stopped in the mock host: a restore over it is possible.
	await backUpNow(page, "haos");
	await openItem(page, "haos");
	const sheet = await openRestore(page, "haos", isMobile);

	await sheet.getByRole("button", { name: "Next" }).click(); // from Backup to What
	await sheet.getByRole("button", { name: "Next" }).click(); // from What to Where
	await sheet.getByRole("button", { name: "Over the machine" }).click();
	await expect(
		sheet.getByRole("checkbox", {
			name: /Keep the old disks as a safety copy/,
		}),
	).toBeChecked();
	await sheet.getByRole("button", { name: "Next" }).click(); // from Where to Changes
	await expect(sheet.getByTestId("bk-changes")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click(); // from Changes to Confirm

	await shot(page, "restore-confirm-over", isMobile);
	const go = sheet.getByRole("button", { name: "Restore over haos" });
	await expect(
		sheet.getByText("The old disks are kept, detached"),
	).toBeVisible();
	await expect(go).toBeDisabled();
	await sheet.getByLabel("Type haos to confirm").fill("hao");
	await expect(go).toBeDisabled();
	await sheet.getByLabel("Type haos to confirm").fill("haos");
	await expect(go).toBeEnabled();
	await go.click();
	await expect(sheet.getByText("The backup is restored")).toBeVisible({
		timeout: 60_000,
	});
	await sheet.getByRole("button", { name: "Done" }).click();
	await expect(sheet).toHaveCount(0);
});

test("a folder of the host is restored in place: its old content is moved aside", async ({
	page,
	server,
	isMobile,
}) => {
	// A folder with a file in it. It lies outside the mock host's data folder: a host folder item refuses neo's own folders (the
	// data folder holds neo.db and the files area) and /tmp, so it is made under the run's output folder (cleared by the next run).
	await mkdir(HOST_FOLDERS, { recursive: true });
	const folder = await mkdtemp(join(HOST_FOLDERS, "photos-"));
	await writeFile(join(folder, "one.txt"), "one");

	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);

	// Settings, This host: add the folder as an item.
	await gotoApp(page, "/backups/settings");
	const backups = appFrame(page, "backups");
	await backups
		.getByRole("button", { name: /Add folders/ })
		.first()
		.click();
	const add = page.getByRole("dialog", { name: "Add folders" });
	await add.getByLabel("Name").fill("Photos");
	await add.getByRole("button", { name: "Add a folder…" }).click();
	const picker = page.getByRole("dialog", { name: "Add a folder" });
	// exact: the Up button of the path bar is "Parent folder"
	await picker.getByLabel("Folder", { exact: true }).fill(folder);
	await picker.getByRole("button", { name: "Use this folder" }).click();
	await add.getByRole("button", { name: "Add item" }).click();
	// the new item's page opens on What is included
	await expect(
		backups.getByRole("tablist", { name: "Item sections" }),
	).toBeVisible();

	await backUpNow(page, "Photos");
	await openItem(page, "Photos");
	const sheet = await openRestore(page, "Photos", isMobile);
	await sheet.getByRole("button", { name: "Next" }).click(); // from Backup to What
	await sheet.getByRole("button", { name: "Next" }).click(); // from What to Where
	await sheet.getByRole("radio", { name: /In place/ }).click();
	await expect(sheet.getByText("The live files are replaced")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click(); // from Where to Changes
	await expect(sheet.getByTestId("bk-changes")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click(); // from Changes to Confirm

	const go = sheet.getByRole("button", { name: "Restore in place" });
	await expect(go).toBeDisabled();
	await sheet.getByLabel("Type Photos to confirm").fill("Photos");
	await go.click();
	await expect(sheet.getByText("The backup is restored")).toBeVisible({
		timeout: 60_000,
	});
	await expect(
		sheet.getByRole("link", { name: "Open the folder in Files" }),
	).toBeVisible();
	await sheet.getByRole("button", { name: "Done" }).click();
});
