import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// Disk > Drives around a system move, on the mock host (T24): the old system disk can be erased once its keep period is over (the typed
// device name, the sign-in, the methods that will be tried), and the new disk shows "in progress" with no way to format it. Both
// projects (desktop and phone). `NEO_MOCK_SYSTEM_MOVE` picks the state of the move; every test starts its own server.
const FEATURES =
	"home,machines,docker,terminal,settings,settings.storage,desktop";

const card = (page: Page, model: string): Locator =>
	appFrame(page, "disk").locator(".card").filter({ hasText: model });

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

test.describe("the keep period is over", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_SYSTEM_MOVE: "target-kept-due",
		},
	});

	test("erase the old system disk: typed name, methods named, sign-in, result", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk/drives");
		const old = card(page, "Mock M.2 SSD 512GB");
		await expect(
			old.getByText("Old system disk", { exact: true }),
		).toBeVisible();
		await old
			.getByRole("button", { name: "Erase the old system disk sdd" })
			.click();

		const dialog = page.getByRole("dialog", {
			name: /Erase the old system disk/,
		});
		await expect(
			dialog.getByText("Everything on it is erased for good"),
		).toBeVisible();
		// the dialog names what will be tried before anything runs
		await expect(
			dialog.getByRole("list", { name: "Methods that will be tried" }),
		).toBeVisible();
		const erase = dialog.getByRole("button", { name: "Erase the disk" });
		await expect(erase).toBeDisabled();
		await dialog.getByLabel("Type sdd to confirm").fill("sdc");
		await expect(erase).toBeDisabled();
		await dialog.getByLabel("Type sdd to confirm").fill("sdd");
		await expect(erase).toBeEnabled();
		await erase.click();
		await confirmIfAsked(page);
		await expect(dialog.getByText("The old system disk is erased")).toBeVisible(
			{
				timeout: 30_000,
			},
		);
		await dialog
			.getByRole("button", { name: "Close" })
			.filter({ hasText: "Close" })
			.click();
		await expect(dialog).toHaveCount(0);
		// the way back is gone: there is nothing left to erase on that card
		await expect(
			old.getByRole("button", { name: "Erase the old system disk sdd" }),
		).toHaveCount(0);
	});
});

test.describe("an erase was stopped and the disk has no partition table any more", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_SYSTEM_MOVE: "target-erase-stopped",
		},
	});

	test("the disk is still the old system disk, the button is there and the erase can be repeated", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk/drives");
		const old = card(page, "Mock M.2 SSD 512GB");
		await expect(
			old.getByText("Old system disk", { exact: true }),
		).toBeVisible();
		// it cannot be formatted as if it were an ordinary blank disk: it is still the way back
		await expect(old.getByRole("button", { name: /^Format / })).toHaveCount(0);
		await old
			.getByRole("button", { name: "Erase the old system disk sdd" })
			.click();
		const dialog = page.getByRole("dialog", {
			name: /Erase the old system disk/,
		});
		await expect(
			dialog.getByRole("list", { name: "Methods that will be tried" }),
		).toBeVisible();
		await dialog.getByLabel("Type sdd to confirm").fill("sdd");
		await dialog.getByRole("button", { name: "Erase the disk" }).click();
		await confirmIfAsked(page);
		await expect(dialog.getByText("The old system disk is erased")).toBeVisible(
			{ timeout: 30_000 },
		);
	});
});

test.describe("the new disk is being prepared", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_SYSTEM_MOVE: "source-preparing",
		},
	});

	test("the new disk says the move is in progress and cannot be formatted", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk/drives");
		const fresh = card(page, "Samsung SSD 990 PRO 1TB");
		await expect(
			fresh.getByText("New system disk (move in progress)"),
		).toBeVisible();
		await expect(
			fresh.getByText("Being prepared as the new system disk").first(),
		).toBeVisible();
		await expect(fresh.getByRole("button", { name: /^Format / })).toHaveCount(
			0,
		);
		await expect(
			fresh.getByRole("button", { name: /^Partition / }),
		).toHaveCount(0);
		await expect(
			fresh.getByRole("button", { name: /Erase the old system disk/ }),
		).toHaveCount(0);
	});
});
