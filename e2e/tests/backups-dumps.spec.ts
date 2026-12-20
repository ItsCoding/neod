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
import { appFrame } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},machines.backups` },
});

/** The seeded stack "nextcloud" has a Postgres service named db; its dump is switched on in What is included. */
async function switchDumpOn(page: Page) {
	await openItem(page, "nextcloud");
	const frame = appFrame(page, "backups");
	await frame
		.getByRole("tablist", { name: "Item sections" })
		.getByRole("tab", { name: "What is included" })
		.click();
	const section = frame.getByTestId("bk-dumps");
	await expect(section.getByText("Postgres")).toBeVisible();
	await expect(section.getByText("No dump yet")).toBeVisible();
	const dump = section.getByRole("switch", { name: "Dump the database of db" });
	await expect(dump).not.toBeChecked();
	await dump.click({ force: true });
	await expect(dump).toBeChecked();
	return section;
}

test("a dump is switched on, backed up, restored as a file and loaded with the service's name", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	const section = await switchDumpOn(page);
	await shot(page, "dumps-included", isMobile);

	// Back up (the mock host dumps a few rows) and look at the section again: the dump has a size now.
	await backUpNow(page, "nextcloud");
	await openItem(page, "nextcloud");
	const frame = appFrame(page, "backups");
	await frame
		.getByRole("tablist", { name: "Item sections" })
		.getByRole("tab", { name: "What is included" })
		.click();
	await expect(section.getByText(/Last dump: /)).toBeVisible();

	// Restore the dump as a file: nothing is replaced, so no name is asked for.
	await section.getByRole("button", { name: "Restore the dump of db" }).click();
	const sheet = page.getByRole("dialog", {
		name: "Restore the database of db",
	});
	await expect(sheet).toBeVisible();
	await expect(sheet.getByRole("radio", { name: /As a file/ })).toBeChecked();
	await expect(sheet.getByLabel(/Type db to confirm/)).toHaveCount(0);
	await shot(page, "dumps-sheet-file", isMobile);
	await sheet.getByRole("button", { name: "Restore as a file" }).click();
	await expect(sheet.getByText("The dump is ready")).toBeVisible({
		timeout: 60_000,
	});
	await expect(
		sheet.getByRole("link", { name: "Open the folder in Files" }),
	).toBeVisible();
	await sheet.getByRole("button", { name: "Done" }).click();
	await expect(sheet).toHaveCount(0);

	// Load it into the database: the service's name must be typed, and what happens is said first.
	await section.getByRole("button", { name: "Restore the dump of db" }).click();
	await expect(sheet).toBeVisible();
	await sheet.getByRole("radio", { name: /Load into the database/ }).check();
	await expect(
		sheet.getByText(/The other services of nextcloud are stopped meanwhile/),
	).toBeVisible();
	const go = sheet.getByRole("button", { name: "Load into the database" });
	await expect(go).toHaveAttribute("aria-disabled", "true");
	await sheet.getByLabel("Type db to confirm").fill("d");
	await expect(go).toHaveAttribute("aria-disabled", "true");
	await sheet.getByLabel("Type db to confirm").fill("db");
	await expect(go).not.toHaveAttribute("aria-disabled", "true");
	await shot(page, "dumps-sheet-load", isMobile);
	await go.click();
	await expect(sheet.getByText("The dump is loaded")).toBeVisible({
		timeout: 60_000,
	});
	await sheet.getByRole("button", { name: "Done" }).click();
	await expect(sheet).toHaveCount(0);
});

test("a stack restored in place offers to load its database after the files", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await switchDumpOn(page);
	// the seeded Postgres stack is stopped for its files by default; turn that off so that the files are not consistent
	const frame = appFrame(page, "backups");
	await frame
		.getByRole("switch", { name: /Stop the stack during its backup/ })
		.click({ force: true });
	await backUpNow(page, "nextcloud");
	await openItem(page, "nextcloud");
	await expect(frame.getByTestId("bk-point").first()).toBeVisible();
	await pointAction(page, "Restore", isMobile);
	const sheet = page.getByRole("dialog", { name: "Restore nextcloud" });
	await sheet.getByRole("button", { name: "Next" }).click(); // Backup to What
	await sheet.getByRole("button", { name: "Next" }).click(); // What to Where
	await sheet.getByRole("radio", { name: /In place/ }).check();
	const load = sheet.getByRole("checkbox", {
		name: /Load the database from the dump after the files/,
	});
	await expect(load).toBeChecked();
	await expect(
		sheet.getByText(/only as good as after a crash/, { exact: false }),
	).toBeVisible();
	await shot(page, "dumps-where", isMobile);
	await sheet.getByRole("button", { name: "Next" }).click(); // Where to Changes (B4)
	await sheet.getByRole("button", { name: "Next" }).click(); // Changes to Confirm
	await expect(
		sheet.getByText(/the dump of db is loaded into the database/),
	).toBeVisible();
	await sheet.getByLabel("Type nextcloud to confirm").fill("nextcloud");
	await sheet.getByRole("button", { name: "Restore in place" }).click();
	await expect(sheet.getByText("The backup is restored")).toBeVisible({
		timeout: 90_000,
	});
	await expect(
		sheet.getByText(/the dump of db was loaded into the database/),
	).toBeVisible();
	await sheet.getByRole("button", { name: "Done" }).click();
	await expect(sheet).toHaveCount(0);
});
