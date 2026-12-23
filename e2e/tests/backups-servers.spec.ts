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

const NAME = "example-server";

/** Fills the first step of "Add a server" and looks at the host key; the address decides how the mock server answers. */
async function connect(page: Page, address: string) {
	await gotoApp(page, "/backups");
	const frame = appFrame(page, "backups");
	await frame.getByRole("button", { name: "Add a server" }).first().click();
	const sheet = page.getByRole("dialog", { name: "Add a server" });
	await expect(sheet).toBeVisible();
	// nothing is filled in beforehand
	await expect(sheet.getByLabel("Name in neod")).toHaveValue("");
	await expect(sheet.getByLabel("Address")).toHaveValue("");
	await sheet.getByLabel("Name in neod").fill(NAME);
	await sheet.getByLabel("Address").fill(address);
	await sheet.getByLabel("User").fill("backup");
	// neo's key is shown as the line that adds it on the server, and no private key anywhere
	await expect(sheet.getByText(/authorized_keys/).first()).toBeVisible();
	await expect(sheet).not.toContainText("PRIVATE KEY");
	await sheet.getByRole("button", { name: "Test the connection" }).click();
	// the first look does not log in: the fingerprint is shown to be trusted
	await expect(sheet.getByTestId("bk-host-fp")).toContainText("SHA256:");
	await sheet.getByRole("button", { name: "Trust this key and test" }).click();
	return sheet;
}

test("a server is added: key trusted, folder and project picked, backed up, restored as a copy and removed", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);

	const sheet = await connect(page, "backup.example.org");
	await expect(sheet.getByText("Connected as backup")).toBeVisible();
	await shot(page, "servers-add-connect", isMobile);
	await sheet.getByRole("button", { name: "Next" }).click();

	// What: the folder browser starts in the user's home on the server; nothing is picked beforehand
	await expect(
		sheet.getByRole("navigation", { name: "Path" }).getByRole("button"),
	).toHaveText(["/", "home", "backup"]);
	await expect(sheet.getByTestId("bk-remote-selected")).toHaveCount(0);
	await expect(sheet.getByRole("button", { name: "Next" })).toBeDisabled();
	await sheet
		.getByRole("checkbox", { name: "Back up /home/backup/documents" })
		.check();
	await expect(sheet.getByTestId("bk-remote-projects")).toBeVisible();
	await sheet.getByRole("checkbox", { name: /authentik/ }).check();
	await expect(
		sheet.getByText(/Database found: Postgres \(db\)/),
	).toBeVisible();
	// a container that was started by hand (docker run) is ticked too
	await expect(sheet.getByTestId("bk-remote-containers")).toBeVisible();
	await sheet.getByRole("checkbox", { name: /plex/ }).check();
	await shot(page, "servers-add-what", isMobile);
	await sheet.getByRole("button", { name: "Next" }).click();

	// Confirm: it goes into the same repository; the first backup is done by hand below
	await expect(sheet.getByText("Check and confirm")).toBeVisible();
	await expect(sheet.getByText("/home/backup/documents")).toBeVisible();
	await expect(sheet.getByText("Other containers")).toBeVisible();
	await expect(sheet.getByText("plex", { exact: true })).toBeVisible();
	await sheet.getByRole("checkbox", { name: /Back up now as well/ }).uncheck();
	await shot(page, "servers-add-confirm", isMobile);
	await sheet.getByRole("button", { name: "Add the server" }).click();
	await expect(sheet).toHaveCount(0);

	// the items are in the list of the Overview, under the server's name
	await gotoApp(page, "/backups");
	const frame = appFrame(page, "backups");
	await expect(
		frame.getByRole("link", { name: `${NAME} › Folders`, exact: true }).first(),
	).toBeVisible();
	await expect(
		frame
			.getByRole("link", { name: `${NAME} › authentik`, exact: true })
			.first(),
	).toBeVisible();
	await expect(
		frame.getByRole("link", { name: `${NAME} › plex`, exact: true }).first(),
	).toBeVisible();

	// back up the folders item and restore it as a copy next to the original on the server
	await backUpNow(page, `${NAME} › Folders`);
	await openItem(page, `${NAME} › Folders`);
	await expect(frame.getByTestId("bk-point").first()).toBeVisible();
	await pointAction(page, "Restore", isMobile);
	const restore = page.getByRole("dialog", {
		name: `Restore ${NAME} › Folders`,
	});
	await expect(restore).toBeVisible();
	await restore.getByRole("button", { name: "Next" }).click(); // Backup to What
	await expect(restore.getByText("All folders")).toBeVisible();
	await restore.getByRole("button", { name: "Next" }).click(); // What to Where
	await expect(restore.getByRole("radio", { name: /As a copy/ })).toBeChecked();
	await expect(
		restore.getByText(/<path>\.neo-restored-<date>/).first(),
	).toBeVisible();
	await shot(page, "servers-restore-where", isMobile);
	await restore.getByRole("button", { name: "Next" }).click(); // Where to Changes (B4)
	await restore.getByRole("button", { name: "Next" }).click(); // Changes to Confirm
	await expect(restore.getByLabel(/Type .* to confirm/)).toHaveCount(0);
	await restore.getByRole("button", { name: "Restore as a copy" }).click();
	await expect(restore.getByText("The copy is on the server")).toBeVisible({
		timeout: 60_000,
	});
	await restore.getByRole("button", { name: "Done" }).click();
	await expect(restore).toHaveCount(0);

	// In place asks for the item's full name
	await pointAction(page, "Restore", isMobile);
	const inPlace = page.getByRole("dialog", {
		name: `Restore ${NAME} › Folders`,
	});
	await inPlace.getByRole("button", { name: "Next" }).click();
	await inPlace.getByRole("button", { name: "Next" }).click();
	await inPlace.getByRole("radio", { name: /In place/ }).check();
	await inPlace.getByRole("button", { name: "Next" }).click(); // Where to Changes (B4)
	await inPlace.getByRole("button", { name: "Next" }).click(); // Changes to Confirm
	const go = inPlace.getByRole("button", { name: "Restore in place" });
	await expect(go).toBeDisabled();
	await inPlace
		.getByLabel(`Type ${NAME} › Folders to confirm`)
		.fill(`${NAME} › Folders`);
	await expect(go).toBeEnabled();
	await inPlace.getByRole("button", { name: "Close" }).click();

	// The server's page (from the item's Schedule tab), then remove it: the name is typed, its backups stay
	await frame.getByRole("tab", { name: "Schedule" }).click();
	await frame.getByRole("button", { name: "Details…" }).click();
	await expect(frame.getByRole("heading", { name: NAME })).toBeVisible();
	const details = frame.getByTestId("bk-server-details");
	await expect(details.getByText("backup@backup.example.org:22")).toBeVisible();
	await expect(frame).not.toContainText("PRIVATE KEY");
	// the server's facts, its disks (one `df` over SSH, the mock server's disk) and its items
	await expect(frame.getByText("320 GB free of 500 GB")).toBeVisible();
	await expect(frame.getByTestId("bk-server-space")).toBeVisible();
	await expect(frame.getByText("Last backup", { exact: true })).toBeVisible();
	await expect(
		frame.getByText("Backs up", { exact: true }).first(),
	).toBeVisible();
	if (!isMobile) {
		// the sidebar: the server's row (it is the open page) with its items below it
		const nav = frame.getByRole("navigation", { name: "Backups sections" });
		await expect(
			nav.getByRole("link", { name: new RegExp(`^${NAME}( |$)`) }),
		).toHaveAttribute("aria-current", "page");
		await expect(
			nav.getByRole("group", { name: NAME }).getByRole("link", {
				name: /^Folders/,
			}),
		).toBeVisible();
	}
	await frame.getByRole("button", { name: "Test the connection" }).click();
	await expect(details.getByText("Connected", { exact: true })).toBeVisible();
	// the add sheet's look is the first scan: it is not "Not scanned yet", and what was not ticked is ignored, not new
	await expect(details.getByText("What is not backed up")).toBeVisible();
	await expect(details.getByText("Not scanned yet.")).toHaveCount(0);
	await expect(details.getByText(/Last scan/)).toBeVisible();
	await expect(details.getByTestId("bk-found-new")).toHaveCount(0);
	await expect(
		details.getByRole("button", { name: "Stop ignoring notes-db" }),
	).toBeVisible();
	await shot(page, "servers-page", isMobile);
	await frame.getByRole("button", { name: "Remove server…" }).click();
	const confirm = page.getByRole("dialog", { name: `Remove ${NAME}?` });
	await expect(
		confirm.getByRole("button", { name: "Remove server" }),
	).toBeDisabled();
	await confirm.getByRole("textbox").fill(NAME);
	await confirm.getByRole("button", { name: "Remove server" }).click();
	await expect(confirm).toHaveCount(0);

	// The rule: its items stay in the list, switched off and marked "server removed", with their backups. The check waits for the
	// list to load (a count of zero would also be true while it is still a skeleton).
	await gotoApp(page, "/backups");
	const kept = frame.getByRole("link", {
		name: `${NAME} › Folders`,
		exact: true,
	});
	await expect(kept.first()).toBeVisible();
	await openItem(page, `${NAME} › Folders`);
	await frame.getByRole("tab", { name: "Schedule" }).click();
	const gone = frame.getByTestId("bk-server-gone");
	await expect(gone).toBeVisible();
	await expect(gone).toContainText(
		"look into them in the Browse tab and download what you need",
	);
	await expect(gone).toContainText("cannot be restored to the server");
	await expect(gone).not.toContainText(/Restore or delete it/i);
	await shot(page, "servers-removed-item", isMobile);

	// Deleting the item asks for its full name, then it is gone from the list; the other item of the server is still there
	await frame.getByTestId("bk-delete-item").click();
	const del = page.getByRole("dialog", { name: `Delete ${NAME} › Folders?` });
	await expect(del.getByRole("button", { name: "Delete item" })).toBeDisabled();
	await del.getByRole("textbox").fill(`${NAME} › Folders`);
	await del.getByRole("button", { name: "Delete item" }).click();
	await expect(del).toHaveCount(0);
	await gotoApp(page, "/backups");
	await expect(
		frame
			.getByRole("link", { name: `${NAME} › authentik`, exact: true })
			.first(),
	).toBeVisible();
	await expect(kept).toHaveCount(0);
});

test("a server that refuses neod's key is not added: the reason is shown and Next stays off", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	const sheet = await connect(page, "down.example.org");
	await expect(sheet.getByText("Could not connect")).toBeVisible();
	await expect(
		sheet.getByText(/Permission denied \(publickey\)/),
	).toBeVisible();
	await expect(sheet.getByRole("button", { name: "Next" })).toBeDisabled();
	await shot(page, "servers-add-failed", isMobile);
});
