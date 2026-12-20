import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	backUpNow,
	openItem,
	pointAction,
	setUpRepository,
} from "../fixtures/backups.ts";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// A folder of this machine that the seeded stack jellyfin binds (the mock host seeds it with NEO_MOCK_STACK_BIND) and that a backup
// may read from (NEO_BIND_BACKUP_ROOTS: the usual /srv, /mnt, /media, /home and /opt do not exist for a test).
const ROOT = mkdtempSync(join(process.cwd(), "node_modules", ".neo-e2e-bind-"));
const MEDIA = join(ROOT, "media");
mkdirSync(join(MEDIA, "photos"), { recursive: true });
writeFileSync(join(MEDIA, "a.txt"), "from the bind mount\n");
writeFileSync(join(MEDIA, "photos", "b.txt"), "a photo\n");

test.use({
	serverEnv: {
		NEO_FEATURES: `${DOCKER_FEATURES},machines.backups`,
		NEO_MOCK_STACK_BIND: MEDIA,
		NEO_BIND_BACKUP_ROOTS: ROOT,
	},
});

test("a bind mount is switched on, backed up with the stack, browsed, downloaded and one file restored as a copy", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await openItem(page, "jellyfin");
	const frame = appFrame(page, "backups");

	// What is included: the bind mount is listed with a switch that works
	await frame
		.getByRole("tablist", { name: "Item sections" })
		.getByRole("tab", { name: "What is included" })
		.click();
	const binds = frame.getByTestId("bk-binds");
	await expect(binds.getByText(MEDIA)).toBeVisible();
	await expect(binds.getByText("Host folder")).toBeVisible();
	const bind = binds.getByRole("switch", {
		name: `Back up bind mount ${MEDIA}`,
	});
	await expect(bind).not.toBeChecked();
	await bind.click({ force: true });
	await expect(bind).toBeChecked();

	// the backup lists it among what goes in, and takes it with the volumes
	await openItem(page, "jellyfin");
	await frame.getByRole("button", { name: "Back up now" }).first().click();
	const run = page.getByRole("dialog", { name: "Back up now" });
	await expect(run.getByText(`Bind mount ${MEDIA}`)).toBeVisible();
	await run.getByRole("button", { name: "Back up", exact: true }).click();
	await expect(run.getByText("The backup is ready")).toBeVisible({
		timeout: 60_000,
	});
	await run.getByRole("button", { name: "Done" }).click();

	// Browse: the bind mount is a folder of the backup named by its host folder
	await openItem(page, "jellyfin");
	await frame.getByRole("tab", { name: "Browse" }).click();
	const browse = frame.getByTestId("bk-browse");
	const files = browse.getByTestId("bk-files");
	await expect(files.getByText("Bind mounts")).toBeVisible();
	await files.getByRole("button", { name: /Bind mounts/ }).click();
	await files.getByRole("button", { name: new RegExp(MEDIA) }).click();
	await expect(files.getByText("a.txt")).toBeVisible();
	await expect(files.getByText("photos")).toBeVisible();

	// a file downloads as itself
	await files.getByRole("checkbox", { name: "Select a.txt" }).check();
	const download = page.waitForEvent("download");
	await browse.getByTestId("bk-download").click();
	const saved = await download;
	expect(saved.suggestedFilename()).toBe("a.txt");
	const { readFile } = await import("node:fs/promises");
	expect(await readFile(await saved.path(), "utf8")).toBe(
		"from the bind mount\n",
	);

	// the picked file is restored as a copy into the restore area; the folder is not touched
	await browse.getByTestId("bk-restore-selection").click();
	const sheet = page.getByRole("dialog", { name: "Restore jellyfin" });
	await expect(sheet.getByRole("radio", { name: /As a copy/ })).toBeChecked();
	await sheet.getByRole("button", { name: "Next" }).click();
	await expect(sheet.getByTestId("bk-changes")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click();
	await sheet.getByRole("button", { name: "Restore as a copy" }).click();
	await expect(sheet.getByText("The files are restored as a copy")).toBeVisible(
		{ timeout: 60_000 },
	);
	await sheet.getByRole("button", { name: "Done" }).click();
	await expect(sheet).toHaveCount(0);
	expect(await readFile(join(MEDIA, "a.txt"), "utf8")).toBe(
		"from the bind mount\n",
	);
});

test("a bind mount restored as a whole choice: a copy goes to the restore area, in place needs the stack's name", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await openItem(page, "jellyfin");
	const frame = appFrame(page, "backups");
	await frame
		.getByRole("tablist", { name: "Item sections" })
		.getByRole("tab", { name: "What is included" })
		.click();
	const bind = frame
		.getByTestId("bk-binds")
		.getByRole("switch", { name: `Back up bind mount ${MEDIA}` });
	await bind.click({ force: true });
	// the switch is saved before the backup starts (the backup reads what is stored)
	await expect(bind).toBeChecked();
	await backUpNow(page, "jellyfin");
	await openItem(page, "jellyfin");

	// the restore sheet offers the bind mount as a part of its own
	await pointAction(page, "Restore", isMobile);
	const sheet = page.getByRole("dialog", { name: "Restore jellyfin" });
	await sheet.getByRole("button", { name: "Next" }).click();
	await sheet
		.getByRole("radio", { name: new RegExp(`Bind mount ${MEDIA}`) })
		.click();
	await sheet.getByRole("button", { name: "Next" }).click();
	await expect(sheet.getByText(/restore area/).first()).toBeVisible();
	await sheet.getByRole("radio", { name: /In place/ }).click();
	await expect(sheet.getByText("The live folder is replaced")).toBeVisible();
	await sheet.getByRole("button", { name: "Next" }).click();
	await sheet.getByRole("button", { name: "Next" }).click();
	await expect(
		sheet.getByRole("button", { name: "Restore in place" }),
	).toBeDisabled();
	await sheet.getByRole("textbox").fill("jellyfin");
	await sheet.getByRole("button", { name: "Restore in place" }).click();
	await expect(sheet.getByText(/restored/i).first()).toBeVisible({
		timeout: 60_000,
	});
});
