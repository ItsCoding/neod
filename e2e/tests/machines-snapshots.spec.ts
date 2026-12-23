import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

test("snapshot take, roll back with safety, delete", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/dev-debian-01/snapshots");
	const frame = appFrame(page, "machines");
	await expect(frame.getByText("You are here")).toBeVisible();

	// A snapshot is listed by its delete button, the one thing every row has exactly once.
	const deleteFirst = frame.getByRole("button", {
		name: "Delete snapshot e2e-first",
	});

	// Take
	await frame.getByRole("button", { name: "Take snapshot" }).click();
	let dialog = page.getByRole("dialog", { name: "Take snapshot" });
	await dialog.getByLabel("Name").fill("e2e-first");
	await dialog.getByLabel(/Description/).fill("made by the e2e test");
	await dialog.getByRole("button", { name: "Take snapshot" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(deleteFirst).toBeVisible();
	await expect(frame.getByText("made by the e2e test")).toBeVisible();

	// Roll back, with the safety snapshot (on by default)
	await deleteFirst
		.locator("xpath=ancestor::li[1]")
		.getByRole("button", { name: /Roll back/ })
		.click();
	dialog = page.getByRole("dialog", { name: /Roll back to/ });
	await expect(dialog.getByLabel(/safety snapshot/)).toBeChecked();
	await dialog.getByRole("button", { name: "Roll back" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(
		frame.getByRole("button", {
			name: /^Delete snapshot before-rollback-\d{4}$/,
		}),
	).toBeVisible();

	// Delete
	await deleteFirst.click();
	dialog = page.getByRole("dialog", { name: /Delete snapshot/ });
	await dialog.getByRole("button", { name: "Delete snapshot" }).click();
	// The dialog closes once the delete is done. While it is open the list behind it has no roles, so it counts as empty.
	await expect(dialog).toHaveCount(0);
	await expect(deleteFirst).toHaveCount(0);
	await expect(
		frame.getByRole("button", {
			name: /^Delete snapshot before-rollback-\d{4}$/,
		}),
	).toBeVisible();

	// The toast of that delete is still up: the next dialog's button is free all the same (a phone has both at the bottom).
	// The click's short limit is the check: it ends before the toast would have gone.
	await expect(page.getByText("Snapshot e2e-first deleted")).toBeVisible();
	await frame
		.getByRole("button", { name: /^Delete snapshot before-rollback-\d{4}$/ })
		.click();
	await dialog
		.getByRole("button", { name: "Delete snapshot" })
		.click({ timeout: 2_000 });
	await expect(dialog).toHaveCount(0);
});
