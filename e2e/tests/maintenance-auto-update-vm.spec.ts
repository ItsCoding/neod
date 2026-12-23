import { DatabaseSync } from "node:sqlite";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Auto-update of a VM on the mock host: the pretend Debian VM of packages/host/src/mock/vm-apt.ts (3 packages waiting, sudo
// answers the four exact lines of the sudoers file, a reboot changes its boot id). The server ticks every 2 s and polls the VM
// every 200 ms; its zone is UTC so the test can name the time of day.
const VM = "dev-debian-01";
const VM_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01";
const SERVER_ENV = {
	NEO_FEATURES: "home,settings,updates,machines,terminal,terminal.vms",
	NEO_TEST_AUTOUPDATE_TICK_MS: "2000",
	NEO_TEST_AUTOUPDATE_VM_POLL_MS: "200",
	NEO_MOCK_VM_STEP_MS: "100",
	NEO_MOCK_VM_REBOOT_MS: "800",
	TZ: "UTC",
};

const DAY_MS = 86_400_000;
const MIDNIGHT_GUARD_MS = 3 * 60_000;

/** How long until the next midnight UTC when it is closer than the guard, else 0 (the schedule takes the minute of now). */
const midnightWaitMs = () => {
	const left = DAY_MS - (Date.now() % DAY_MS);
	return left < MIDNIGHT_GUARD_MS ? left + 2_000 : 0;
};

/** The item row of the VM: a table row on desktop, a list row on the phone. */
const vmRow = (page: Page) =>
	appFrame(page, "maintenance")
		.getByTestId(`au-row-${VM}`)
		.or(appFrame(page, "maintenance").locator(".lrow", { hasText: VM }));

/**
 * The terminal enrolment itself needs a real ssh login; the spec records what it would have stored (as maintenance.spec.ts
 * does). The seeded internal snapshots go too: the safety snapshot is for a machine that has none.
 */
async function enrolAndClearSnapshots(page: Page, dbPath: string) {
	const db = new DatabaseSync(dbPath);
	db.prepare(
		"INSERT INTO vm_terminal_target (machine_uuid, machine_name, user, port, enrolled_at, host_key_alias) VALUES (?, ?, 'neo', 22, ?, ?)",
	).run(VM_UUID, VM, Date.now(), `neo-vm-${VM_UUID}`);
	db.close();

	await gotoApp(page, `/machines/${VM}/snapshots`);
	const deletes = appFrame(page, "machines").getByRole("button", {
		name: /^Delete snapshot /,
	});
	await expect(deletes.first()).toBeVisible();
	while ((await deletes.count()) > 0) {
		const before = await deletes.count();
		await deletes.first().click();
		const dialog = page.getByRole("dialog", { name: /Delete snapshot/ });
		await dialog.getByRole("button", { name: "Delete snapshot" }).click();
		// The dialog closes once the delete is done. While it is open the list behind it has no roles, so it counts as empty.
		await expect(dialog).toHaveCount(0);
		await expect(deletes).toHaveCount(before - 1);
	}
}

async function openDrawer(page: Page) {
	await gotoApp(page, "/maintenance/auto-update");
	await vmRow(page).click();
	const drawer = page.getByRole("dialog", { name: VM });
	await expect(drawer).toBeVisible();
	return drawer;
}

/** Mode auto, reboot allowed, every day at this minute (UTC), window 30 minutes. */
async function scheduleNow(page: Page, drawer: Locator) {
	await drawer
		.getByTestId("au-ov-mode")
		.getByRole("button", { name: "auto", exact: true })
		.click();
	await drawer
		.getByRole("switch", { name: "Allow reboot if required" })
		.check({ force: true });
	const schedule = drawer.getByTestId("au-ov-schedule");
	await schedule.getByLabel("Every (days)").fill("1");
	await schedule
		.getByLabel("Time")
		.fill(new Date().toISOString().slice(11, 16));
	await drawer
		.getByTestId("au-ov-windowMinutes")
		.getByLabel("Window (minutes)")
		.fill("30");
	await drawer.getByRole("button", { name: "Save" }).click();
	await expect(page.getByText(`${VM} saved`)).toBeVisible();
}

async function passCheck(drawer: Locator) {
	const card = drawer.getByTestId("au-vmsudo");
	await card.getByRole("button", { name: "Check", exact: true }).click();
	await expect(card.getByText("Passed", { exact: true })).toBeVisible({
		timeout: 20_000,
	});
}

test.describe("a VM that updates by itself", () => {
	test.use({ serverEnv: SERVER_ENV });

	test("auto needs a passed sudo check, then the update is made with a safety copy and the reboot, and nothing is left waiting", async ({
		page,
		server,
	}) => {
		const wait = midnightWaitMs();
		test.setTimeout(120_000 + wait);
		if (wait > 0) await page.waitForTimeout(wait);
		await firstRunSetup(page, server);
		await enrolAndClearSnapshots(page, server.dbPath);

		const drawer = await openDrawer(page);
		// the card has the snippet for the enrolled account; auto is refused until a check has passed
		await expect(drawer.getByTestId("au-vmsudo")).toContainText(
			"neo ALL=(root) NOPASSWD:",
		);
		const auto = drawer
			.getByTestId("au-ov-mode")
			.getByRole("button", { name: "auto", exact: true });
		await expect(auto).toBeDisabled();
		await expect(drawer.getByTestId("au-ov-mode")).toContainText(
			"press Check first",
		);

		await passCheck(drawer);
		await expect(auto).toBeEnabled();
		await scheduleNow(page, drawer);
		await drawer.getByRole("button", { name: "Close", exact: true }).click();

		await expect(
			page.getByTestId("au-runs").getByText("Updated", { exact: true }),
		).toBeVisible({ timeout: 90_000 });
		await vmRow(page).click();
		const again = page.getByRole("dialog", { name: VM });
		await again.getByTestId("au-runs").locator("button").first().click();
		const steps = again.getByTestId("au-step");
		await expect(steps.filter({ hasText: "Safety copy" })).toBeVisible();
		await expect(steps.filter({ hasText: "Reboot" })).toBeVisible();
		await expect(steps.filter({ hasText: "Revert" })).toHaveCount(0);

		// the pretend VM has nothing left to install and no reboot waiting
		await gotoApp(page, "/maintenance");
		await page.getByRole("button", { name: "Check all" }).click();
		const vmMx = page.getByTestId(`mx-row-vm:${VM_UUID}`);
		await expect(vmMx).toContainText("Up to date", { timeout: 30_000 });
		await expect(vmMx).not.toContainText("reboot waiting");
	});
});

test.describe("a VM whose upgrade fails", () => {
	// the pretend upgrade installs one of the three packages before it fails, so a revert shows as the packages coming back
	test.use({
		serverEnv: {
			...SERVER_ENV,
			NEO_MOCK_VM_UPGRADE_EXIT: "100",
			NEO_MOCK_VM_UPGRADE_HALF: "1",
		},
	});

	test("the machine is put back, the item is held, Home says so, and Release hold clears it", async ({
		page,
		server,
	}) => {
		const wait = midnightWaitMs();
		test.setTimeout(120_000 + wait);
		if (wait > 0) await page.waitForTimeout(wait);
		await firstRunSetup(page, server);
		await enrolAndClearSnapshots(page, server.dbPath);

		const drawer = await openDrawer(page);
		await passCheck(drawer);
		await scheduleNow(page, drawer);
		await drawer.getByRole("button", { name: "Close", exact: true }).click();

		await expect(
			page.getByTestId("au-runs").getByText("Reverted", { exact: true }),
		).toBeVisible({ timeout: 90_000 });
		await expect(vmRow(page).getByText("Held")).toBeVisible();

		// Home carries an attention item for it (before the run is opened: that marks it as seen)
		await gotoApp(page, "/home");
		await expect(
			appFrame(page, "home")
				.getByText(new RegExp(`Auto-update: ${VM} was reverted`))
				.first(),
		).toBeVisible({ timeout: 15_000 });

		// the machine runs again
		await gotoApp(page, `/machines/${VM}`);
		await expect(
			appFrame(page, "machines").getByText("Up just now"),
		).toBeVisible();

		// and the guest is as it was before the run: all three packages are waiting again (the failed upgrade had installed one)
		await gotoApp(page, "/maintenance");
		await page.getByRole("button", { name: "Check all" }).click();
		await expect(page.getByTestId(`mx-row-vm:${VM_UUID}`)).toContainText(
			/3 updates/,
			{ timeout: 30_000 },
		);

		// the run shows the revert, and the owner releases the hold in the drawer
		await gotoApp(page, "/maintenance/auto-update");
		await vmRow(page).click();
		const again = page.getByRole("dialog", { name: VM });
		await again.getByTestId("au-runs").locator("button").first().click();
		await expect(
			again.getByTestId("au-step").filter({ hasText: "Revert" }),
		).toBeVisible();
		await again.getByRole("button", { name: "Release hold" }).click();
		await expect(
			again.getByRole("button", { name: "Release hold" }),
		).toHaveCount(0);
	});
});

test.describe("a VM without the sudoers rules", () => {
	test.use({ serverEnv: { ...SERVER_ENV, NEO_MOCK_VM_AUTO_SUDO: "0" } });

	test("the check fails and names the lines that are missing, and auto stays off", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await enrolAndClearSnapshots(page, server.dbPath);

		const drawer = await openDrawer(page);
		const card = drawer.getByTestId("au-vmsudo");
		await card.getByRole("button", { name: "Check", exact: true }).click();
		await expect(card.getByText("Failed", { exact: true })).toBeVisible({
			timeout: 20_000,
		});
		await expect(card.locator(".au-missing li")).toHaveCount(4);
		await expect(card.locator(".au-missing li").first()).toContainText(
			"the upgrade",
		);
		await expect(
			drawer
				.getByTestId("au-ov-mode")
				.getByRole("button", { name: "auto", exact: true }),
		).toBeDisabled();
	});
});
