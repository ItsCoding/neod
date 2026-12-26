import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// Moving a machine to the second box and back, and the way from the Terminal to a machine of that box, on the mock host
// (`NEO_MOCK_BOX=1`: a second box "box-2" with machines of its own). Both projects (desktop and phone) run every test.
test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,terminal.vms,settings,desktop",
		NEO_MOCK_BOX: "1",
	},
});

test("moves a machine to the other box, keeps the original, and goes back", async ({
	page,
	server,
}) => {
	test.setTimeout(180_000);
	// the phone shows a menu as a sheet of buttons
	const phone = test.info().project.name === "phone";
	await firstRunSetup(page, server);
	const machines = appFrame(page, "machines");
	await gotoApp(page, "/machines");

	await machines.getByRole("button", { name: "Actions for haos" }).click();
	await page
		.getByRole(phone ? "button" : "menuitem", { name: "Move to box-2…" })
		.click();
	const dialog = page.getByRole("dialog");
	await expect(
		dialog.getByRole("heading", { name: "Move haos to box-2" }),
	).toBeVisible();
	await expect(dialog.getByRole("list", { name: "Checks" })).toBeVisible();
	// backups of machines are off here: the move is refused with the way out, until the backup is left out
	await expect(dialog).toContainText("The backup cannot be made");
	await expect(
		dialog.getByRole("button", { name: "Move haos" }),
	).toHaveAttribute("aria-disabled", "true");
	await dialog.getByRole("checkbox", { name: /Back up haos first/ }).uncheck();
	// what the owner decides on, the backup and how long it takes, is on the screen without scrolling
	const time = dialog.locator(".mch-mv-est");
	await expect(time).toBeAttached();
	await dialog.locator(".dlg-b").evaluate((el) => {
		el.scrollTop = 0;
	});
	await expect(dialog.locator(".mch-mv-opt")).toBeInViewport({ ratio: 1 });
	await expect(time).toBeInViewport({ ratio: 1 });
	await dialog.getByRole("button", { name: "Move haos" }).click();
	await expect(
		dialog.getByRole("heading", { name: "haos is now on box-2" }),
	).toBeVisible({ timeout: 90_000 });
	await dialog.getByRole("button", { name: "Done" }).click();

	// the original is a row of its own with its own menu
	await expect(
		machines.getByRole("button", {
			name: "Actions for the original of haos",
		}),
	).toBeVisible();
	// its longer lines do not push the table's columns out of the window
	if (!phone)
		await expect
			.poll(() =>
				machines
					.locator(".mch-tbl .tbl-scroll")
					.evaluate((el) => el.scrollWidth - el.clientWidth),
			)
			.toBeLessThanOrEqual(0);

	await gotoApp(page, "/machines/haos");
	// both buttons of the notice are on the screen, also a narrow one
	await expect(
		machines.getByRole("button", { name: "Delete the original…" }),
	).toBeInViewport({ ratio: 1 });
	await machines.getByRole("button", { name: /^Go back to / }).click();
	await dialog
		.getByRole("button", { name: "Delete the copy and go back" })
		.click();
	await confirmWithPassword(page);
	await expect(
		page.getByRole("heading", { name: /^haos is on .+ again$/ }),
	).toBeVisible({ timeout: 90_000 });
});

test("a new terminal session leads to setting up access for a machine of the other box", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/terminal/new");
	await page.getByRole("button", { name: /^Where:/ }).click();
	await page
		.getByRole("link", { name: "Set up terminal access for media-server" })
		.click();
	const machines = appFrame(page, "machines");
	await expect(
		machines.getByRole("button", { name: "Set up terminal access" }),
	).toBeVisible();
});
