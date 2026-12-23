import { pointAction, setUpRepository } from "../fixtures/backups.ts";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, firstRunSetupWithNames } from "../fixtures/session.ts";

test.describe("with the repository set up", () => {
	test.use({
		serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},machines.backups` },
	});

	test("a machine: back up now from its tab, verify, restore as a new machine, see it in the Timeline", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
		await setUpRepository(page);

		// The Machines tab is a summary: the state, the newest backup and the way into Backups.
		await gotoApp(page, "/machines/win11-desktop/backups");
		const machines = appFrame(page, "machines");
		await expect(machines.getByText("Never backed up")).toBeVisible();
		await expect(machines.getByText("No backup yet")).toBeVisible();

		// Back up now from there: the job's progress, then the summary has the backup (the schedule is still off).
		await machines.getByRole("button", { name: "Back up now" }).click();
		const run = page.getByRole("dialog", { name: "Back up now" });
		// a note on this one backup: it is kept until the owner deletes it
		await run.getByRole("textbox", { name: /^Note/ }).fill("before v5 upgrade");
		await expect(
			run.getByRole("combobox", { name: "Keep this backup" }),
		).toHaveValue("forever");
		await run.getByRole("button", { name: "Back up", exact: true }).click();
		await expect(run.getByText("The backup is ready")).toBeVisible({
			timeout: 60_000,
		});
		await run.getByRole("button", { name: "Done" }).click();
		await expect(run).toHaveCount(0);
		await expect(machines.getByText("Switched off")).toBeVisible();
		await expect(machines.getByText("No backup yet")).toHaveCount(0);

		// In Backups the backup is listed with Verify and Restore.
		await machines.getByRole("link", { name: "Open in Backups" }).click();
		const point = appFrame(page, "backups").getByTestId("bk-point").first();
		await expect(point).toBeVisible();
		await expect(point.getByTestId("bk-user-note")).toHaveText(
			"before v5 upgrade",
		);
		await expect(point.getByText("Kept until you delete it")).toBeVisible();
		await pointAction(page, "Verify", isMobile);
		await expect(page.getByText("The backup is intact")).toBeVisible({
			timeout: 30_000,
		});

		// Restore it as a new machine: the machine appears in the list.
		await pointAction(page, "Restore", isMobile);
		const restore = page.getByRole("dialog", { name: "Restore win11-desktop" });
		await restore.getByRole("button", { name: "Next" }).click(); // Backup
		await restore.getByRole("button", { name: "Next" }).click(); // What
		await expect(
			restore.getByRole("checkbox", { name: /Restore UEFI and TPM state/ }),
		).toBeChecked();
		await restore.getByLabel("Name of the new machine").fill("win11-copy");
		await restore.getByRole("button", { name: "Next" }).click(); // Where
		await expect(restore.getByTestId("bk-changes")).toBeVisible();
		await restore.getByRole("button", { name: "Next" }).click(); // Changes
		await restore
			.getByRole("button", { name: "Restore as new machine" })
			.click();
		await expect(restore.getByText("The backup is restored")).toBeVisible({
			timeout: 60_000,
		});
		await restore.getByRole("button", { name: "Done" }).click();
		await gotoApp(page, "/machines");
		await expect(
			appFrame(page, "machines").getByText("win11-copy").first(),
		).toBeVisible();

		// The Timeline lists the backup.
		await gotoApp(page, "/backups/timeline");
		await expect(
			appFrame(page, "backups")
				.getByTestId("bk-timeline")
				.getByText("win11-desktop")
				.first(),
		).toBeVisible();
	});
});

test.describe("without a NAS share", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES:
				"home,machines,machines.backups,settings,settings.storage,settings.backups,desktop",
		},
	});

	test("the Overview says what is missing and its button opens Disk", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/backups");
		const backups = appFrame(page, "backups");
		await expect(
			backups.getByRole("region", { name: "Set up backups" }),
		).toBeVisible();
		await expect(
			backups.getByText("A NAS share for backups").first(),
		).toBeVisible();

		await backups.getByRole("button", { name: "Open Disk" }).click();
		await expect(
			appFrame(page, "disk").getByRole("button", { name: "Add share" }).first(),
		).toBeVisible();
	});

	test("Back up now says why it cannot run", async ({ page, server }) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/machines/win11-desktop/backups");
		const machines = appFrame(page, "machines");
		await expect(
			machines.getByRole("button", { name: "Back up now" }),
		).toBeDisabled();
	});
});
