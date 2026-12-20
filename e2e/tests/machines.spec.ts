import type { Locator } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

/** The features of a host with the native shell on. */
const NATIVE = "home,machines,terminal,settings,desktop";

/** The list entry of a machine: a table row on desktop, a card on the phone. */
const entry = (frame: Locator, name: string): Locator =>
	frame
		.getByRole("row", { name: new RegExp(name) })
		.or(frame.locator("article", { hasText: name }));

test.describe("Machines in the native shell", () => {
	test.use({ serverEnv: { NEO_FEATURES: NATIVE } });

	test("machines list shows the seed and power off/on of haos works", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/machines");
		const frame = appFrame(page, "machines");
		for (const name of ["dev-debian-01", "haos", "win11-desktop"]) {
			await expect(entry(frame, name)).toBeVisible();
		}
		await expect(entry(frame, "haos")).toContainText("Stopped");

		await entry(frame, "haos").getByRole("button", { name: "Start" }).click();
		await expect(entry(frame, "haos")).toContainText("Running");

		// A reload resyncs from the server: the machine is still on.
		await page.reload();
		await expect(entry(appFrame(page, "machines"), "haos")).toContainText(
			"Running",
		);

		await entry(appFrame(page, "machines"), "haos")
			.getByRole("button", { name: "Actions for haos" })
			.click();
		await page
			.getByRole("menuitem", { name: /^Shut down \(ACPI\)/ })
			.or(page.getByRole("button", { name: /^Shut down \(ACPI\)/ }))
			.first()
			.click();
		// on a touch screen Shut down asks first
		if (isMobile)
			await page
				.getByRole("dialog", { name: "Shut down haos?" })
				.getByRole("button", { name: "Shut down machine" })
				.click();
		await expect(entry(appFrame(page, "machines"), "haos")).toContainText(
			"Stopped",
			{
				timeout: 15_000,
			},
		);
		await page.reload();
		await expect(entry(appFrame(page, "machines"), "haos")).toContainText(
			"Stopped",
		);
	});

	test("expand disk and the restart-pending banner", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/machines/dev-debian-01/hardware");
		const frame = appFrame(page, "machines");

		await frame.getByRole("button", { name: "Expand disk vda" }).click();
		const dialog = page.getByRole("dialog", { name: "Expand disk" });
		const slider = dialog.getByRole("slider", { name: "New disk size" });
		// Only larger sizes are offered (the disk is 100 GB), also before the pool size has arrived.
		await expect(slider).toHaveAttribute("min", "101");
		await expect
			.poll(async () => Number(await slider.inputValue()))
			.toBeGreaterThan(100);
		await slider.focus();
		await slider.press("ArrowRight");
		await slider.press("ArrowRight");
		// the slider holds GiB for the server and reads the same base-1000 size as every other size on screen
		const grown = (await slider.getAttribute("aria-valuetext")) ?? "";
		await dialog.getByRole("button", { name: "Expand disk" }).click();
		await expect(dialog.getByText(`Disk is now ${grown}`)).toBeVisible();
		// The guest-side steps follow, for Linux and Windows.
		await expect(dialog.getByText("Linux guest")).toBeVisible();
		await dialog.getByRole("button", { name: "Done" }).click();
		await expect(frame.getByText(grown).first()).toBeVisible();

		// A vCPU change on a running machine waits for a restart.
		await expect(
			frame.getByRole("link", { name: "Restart pending" }),
		).toHaveCount(0);
		const cpus = frame.getByRole("slider", { name: "Virtual CPUs" });
		await cpus.focus();
		await cpus.press("ArrowRight");
		await frame.getByRole("button", { name: "Save", exact: true }).click();
		await expect(
			frame.getByRole("link", { name: "Restart pending" }),
		).toBeVisible();
		await expect(
			frame.getByRole("button", { name: "Restart now" }),
		).toBeVisible();
		await expect(
			frame.getByText(/take effect after the machine restarts/),
		).toBeVisible();
	});

	test("the window has one Machines window: a machine in the sidebar opens in it", async ({
		page,
		server,
		isMobile,
	}) => {
		test.skip(Boolean(isMobile), "the sidebar is a desktop window's");
		await firstRunSetup(page, server);
		await gotoApp(page, "/machines");
		const frame = appFrame(page, "machines");
		const sidebar = frame.getByRole("navigation", {
			name: "Machines sections",
		});
		await sidebar.getByRole("link", { name: /win11-desktop/ }).click();
		// The hero of the machine is in the same window; the list is one click up.
		await expect(
			frame.getByRole("heading", { level: 1, name: "win11-desktop" }),
		).toBeVisible();
		await expect(page.locator('[data-app-frame="machines"]')).toHaveCount(1);
		await frame
			.getByRole("link", { name: "Machines", exact: true })
			.first()
			.click();
		await expect(frame.getByRole("table")).toBeVisible();
		await expect(page.locator('[data-app-frame="machines"]')).toHaveCount(1);
	});
});

test.describe("below the reserve", () => {
	// The seed uses about 412 GB; a 440 GB pool leaves less than the 10 % reserve.
	test.use({ serverEnv: { NEO_MOCK_POOL_BYTES: "440000000000" } });

	test("Home shows an attention item when the mock pool is below the reserve", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await expect(
			page.getByRole("heading", { name: "Needs attention" }).first(),
		).toBeVisible();
		const card = page.getByRole("region", { name: "Needs attention" });
		await expect(card.getByText("Pool below reserve")).toBeVisible();
		await card.getByRole("link", { name: /Open/ }).click();
		await expect(page).toHaveURL(/\/machines/);
	});
});

test("Home has no attention item with room in the pool", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await expect(
		page.getByRole("heading", { name: "All systems operational" }),
	).toBeVisible();
	await expect(
		page.getByRole("region", { name: "Needs attention" }),
	).toHaveCount(0);
});
