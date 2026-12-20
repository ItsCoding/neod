import { readFile } from "node:fs/promises";
import { backUpNow, openItem, setUpRepository } from "../fixtures/backups.ts";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},machines.backups` },
});

// The mock host's backup of a stack holds one small file in each volume (`data.txt`, "volume <name>"), which the mock restic can
// list, dump and restore. The volume of the seeded jellyfin stack is jellyfin_cache.

test("a backup of a stack is browsed, a file is downloaded and picked files are restored as a copy", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await backUpNow(page, "jellyfin");
	await openItem(page, "jellyfin");
	const frame = appFrame(page, "backups");

	// the Browse tab lists the volumes of the stack and its project folder
	await frame.getByRole("tab", { name: "Browse" }).click();
	const browse = frame.getByTestId("bk-browse");
	await expect(browse).toBeVisible();
	const files = browse.getByTestId("bk-files");
	await expect(files.getByText("jellyfin_cache")).toBeVisible();
	await files.getByRole("button", { name: /jellyfin_cache/ }).click();
	await expect(files.getByText("data.txt")).toBeVisible();
	await expect(
		browse
			.getByRole("navigation", { name: "Path" })
			.getByText("jellyfin_cache"),
	).toBeVisible();

	// nothing is picked: nothing to download or restore yet
	await expect(browse.getByTestId("bk-download")).toBeDisabled();
	await expect(browse.getByTestId("bk-restore-selection")).toBeDisabled();

	// a file downloads as itself, from a one-time link
	await files.getByRole("checkbox", { name: "Select data.txt" }).check();
	await expect(browse.getByTestId("bk-count")).toHaveText("1 item selected");
	const download = page.waitForEvent("download");
	await browse.getByTestId("bk-download").click();
	const saved = await download;
	expect(saved.suggestedFilename()).toBe("data.txt");
	const path = await saved.path();
	expect(await readFile(path, "utf8")).toBe("volume jellyfin_cache\n");

	// the picked file is restored as a copy: the sheet starts at Where, the Changes step comes before Confirm
	await browse.getByTestId("bk-restore-selection").click();
	const sheet = page.getByRole("dialog", { name: "Restore jellyfin" });
	await expect(sheet.getByRole("radio", { name: /As a copy/ })).toBeChecked();
	await sheet.getByRole("button", { name: "Next" }).click();
	const changes = sheet.getByTestId("bk-changes");
	await expect(changes).toBeVisible();
	await expect(changes.getByText("This is the newest backup.")).toBeVisible();
	await expect(changes.getByTestId("bk-changes-since")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click();
	await expect(
		sheet.getByText("Nothing that exists now is changed."),
	).toBeVisible();
	await sheet.getByRole("button", { name: "Restore as a copy" }).click();
	await expect(sheet.getByText("The files are restored as a copy")).toBeVisible(
		{ timeout: 60_000 },
	);
	await expect(
		sheet.getByRole("link", { name: "Open the folder in Files" }),
	).toBeVisible();
	await sheet.getByRole("button", { name: "Done" }).click();
	await expect(sheet).toHaveCount(0);
});

test("the Browse tab is for stacks and neod, not for a machine", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await backUpNow(page, "haos");
	await openItem(page, "haos");
	const frame = appFrame(page, "backups");
	await expect(
		frame.getByRole("tablist", { name: "Item sections" }),
	).toBeVisible();
	await expect(frame.getByRole("tab", { name: "Browse" })).toHaveCount(0);
});
