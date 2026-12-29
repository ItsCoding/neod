import { dataDisk } from "../fixtures/data-disk.ts";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Machine disks on a data disk, on the mock host: the wizard asks for the place, the Hardware tab says where a disk lies and moves it.
// The data disk is set up over the API.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,settings.storage,desktop",
	},
});

test("a machine is made on a data disk and its disk is moved to the system disk", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await dataDisk(page);
	await gotoApp(page, "/machines/new");
	const frame = appFrame(page, "machines");

	await frame
		.getByRole("button", { name: /Blank disk/ })
		.or(frame.getByRole("radio", { name: /Blank disk/ }))
		.first()
		.click();
	const next = frame.getByRole("button", { name: "Next" });
	await next.click();
	await next.click();
	await frame.getByLabel("Name", { exact: true }).fill("vm-1");
	await next.click();
	await frame
		.getByLabel("Place", { exact: true })
		.selectOption({ value: "disk1" });
	await expect(frame.getByText(/^Archive has .* free/)).toBeVisible();
	await next.click();
	await next.click();
	await expect(frame.getByText(/qcow2 thin · Archive/)).toBeVisible();
	await frame.getByRole("button", { name: "Create machine" }).click();
	await expect(
		frame.getByRole("heading", { level: 1, name: "vm-1" }),
	).toBeVisible({ timeout: 30_000 });

	await gotoApp(page, "/machines/vm-1/hardware");
	await expect(frame.getByText("Lies on Archive")).toBeVisible();
	await frame
		.getByRole("button", { name: "Move disk vda" })
		.scrollIntoViewIfNeeded();
	await frame.getByRole("button", { name: "Move disk vda" }).click();
	const dialog = page.getByRole("dialog", { name: "Move disk" });
	await dialog.getByText("Shut vm-1 down for this").click();
	// nothing of the dialog is wider than the screen
	const box = await dialog.boundingBox();
	expect(box?.width ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
		page.viewportSize()?.width ?? 0,
	);
	await dialog.getByRole("button", { name: "Move disk" }).click();
	await expect(dialog.getByText("The disk was moved")).toBeVisible({
		timeout: 60_000,
	});
	await dialog.getByRole("button", { name: "Done" }).click();
	await expect(frame.getByText("Lies on System disk")).toBeVisible();
});
