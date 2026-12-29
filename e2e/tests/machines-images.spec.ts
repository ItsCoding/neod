import type { Page } from "@playwright/test";
import { qcow2 } from "../../apps/server/test/made-images.ts";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Disk images, ready systems and the first start of a machine, on the mock host. Nothing is asked of a maker's server: no ready system is
// downloaded here.
test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,machines.iso-url,terminal,settings,desktop",
	},
});

const PASSWORD = "a password of the e2e run";

/** The menu of a machine's page: a menu on the desktop, a sheet of buttons on the phone. */
async function choose(page: Page, machine: string, item: string) {
	await appFrame(page, "machines")
		.getByRole("button", { name: `More actions for ${machine}` })
		.click();
	await page
		.getByRole(test.info().project.name === "phone" ? "button" : "menuitem", {
			name: item,
		})
		.click();
}

test("a disk image becomes a machine with a user, whose first start is ended by hand", async ({
	page,
	server,
	isMobile,
}) => {
	test.setTimeout(120_000);
	const addresses: string[] = [];
	page.on("request", (request) => addresses.push(request.url()));
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/library");
	const machines = appFrame(page, "machines");

	// the ISO files are open; a disk image that is added opens its own tab
	await page.getByRole("button", { name: "Add image" }).first().click();
	const add = page.getByRole("dialog", { name: "Add image" });
	await add.locator("input[type=file]").setInputFiles({
		name: "cloud.qcow2",
		mimeType: "application/octet-stream",
		buffer: qcow2({ sizeBytes: 12 * 2 ** 30 }),
	});
	await add.getByRole("button", { name: "Start upload" }).click();
	await expect(add).toHaveCount(0, { timeout: 30_000 });
	await expect(
		machines.getByRole("tab", { name: /Disk images/ }),
	).toHaveAttribute("aria-selected", "true");
	const image = machines
		.getByRole("row", { name: /cloud\.qcow2/ })
		.or(machines.locator(".lrow", { hasText: "cloud.qcow2" }));
	await expect(image).toContainText("13 GB");
	await expect(image).toContainText("QCOW2");

	if (isMobile) {
		await image.getByRole("button", { name: "More actions" }).click();
		await page
			.getByRole("button", { name: "Create machine" })
			.or(page.getByRole("link", { name: "Create machine" }))
			.click();
	} else await image.getByRole("link", { name: "Create machine" }).click();
	const next = machines.getByRole("button", { name: "Next" });
	await expect(machines.getByLabel("Disk image", { exact: true })).toHaveValue(
		"cloud.qcow2",
	);
	await next.click();
	await next.click();
	await machines.getByLabel("Name", { exact: true }).fill("e2e-cloud");
	await next.click();
	await machines
		.getByRole("switch", { name: "Set up a user at the first start" })
		.check({ force: true });
	await machines.getByLabel("Name to sign in with").fill("demo");
	await next.click();
	// neither a key nor a password: nobody could sign in
	await expect(
		machines.getByText(/Choose an SSH key or set a password/),
	).toBeVisible();
	await machines.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await next.click();
	await expect(
		machines.getByRole("slider", { name: "Disk size" }),
	).toHaveAttribute("min", "15");
	await next.click();
	await next.click();
	await expect(
		machines.getByText(/^demo signs in at the console/),
	).toBeVisible();
	await machines.getByRole("button", { name: "Create machine" }).click();

	const first = machines.getByRole("region", { name: "First start" });
	await expect(first).toContainText("This is its first start", {
		timeout: 30_000,
	});
	await expect(first).toContainText("Snapshots, copies, images");
	await first.getByRole("button", { name: "End the first start…" }).click();
	const end = page.getByRole("dialog");
	await expect(end).toContainText("nobody can sign in");
	await end.getByRole("button", { name: "End the first start" }).click();
	await expect(first).toHaveCount(0);
	await expect(
		machines.locator("dt", { hasText: "Sign in as" }).locator("+ dd"),
	).toContainText("demo");

	// the password went out once, in the body of the request, and is kept nowhere in the browser
	const kept = await page.evaluate(() =>
		JSON.stringify([
			location.href,
			{ ...localStorage },
			{ ...sessionStorage },
			history.state,
		]),
	);
	expect(kept).not.toContain(PASSWORD);
	expect(decodeURIComponent(addresses.join(" "))).not.toContain(PASSWORD);
});

test("the ready systems say how they are checked, and an image is made of a machine that is off", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/library?show=ready");
	const machines = appFrame(page, "machines");
	const systems = machines.getByRole("list", { name: "Ready systems" });
	await expect(systems.locator("> li", { hasText: "Debian 13" })).toContainText(
		"the maker signs none",
	);
	const ubuntu = systems.locator("> li", { hasText: "Ubuntu 26.04 LTS" });
	await expect(ubuntu).toContainText("Checksum signed by the maker");
	await ubuntu.getByRole("link", { name: /Create a machine/ }).click();
	await expect(
		machines.getByText(/Ubuntu 26\.04 LTS is not in the library yet/),
	).toBeVisible();

	// a small empty machine: neod checks the real free space for the image, and the disks of the mock host's own machines are large
	await gotoApp(page, "/machines/new?source=blank");
	const next = machines.getByRole("button", { name: "Next" });
	await next.click();
	await next.click();
	await machines.getByLabel("Name", { exact: true }).fill("e2e-base");
	await next.click();
	await next.click();
	await next.click();
	// with the keyboard: in a window the footer lies over the end of the page
	const start = machines.getByRole("switch", { name: "Start after creation" });
	await start.press("Space");
	await expect(start).not.toBeChecked();
	await machines.getByRole("button", { name: "Create machine" }).click();
	await expect(
		machines.getByRole("button", { name: "More actions for e2e-base" }),
	).toBeVisible({ timeout: 30_000 });
	await choose(page, "e2e-base", "Make an image…");
	const dialog = page.getByRole("dialog", { name: "Make an image" });
	await expect(dialog).toContainText("What stays in the image");
	await expect(dialog).toContainText("SSH keys");
	await dialog.getByLabel("Name in the library").fill("again.qcow2");
	await dialog.getByRole("button", { name: "Make image" }).click();
	await expect(dialog.getByText("The image is in the library")).toBeVisible({
		timeout: 30_000,
	});
	await dialog.getByRole("button", { name: "Done" }).click();
	await gotoApp(page, "/machines/library?show=images");
	await expect(machines.getByText(/Made from e2e-base/).first()).toBeVisible();
});
