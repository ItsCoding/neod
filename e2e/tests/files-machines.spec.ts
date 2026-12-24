import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, openFromDock } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Machines and their disks in Files, on the mock host. `NEO_MOCK_MACHINES=1` gives dev-debian-01 terminal access: its files
// are a folder of its own on the test's disk, never anything of this computer. `NEO_MOCK_BOX=1` adds a second server with
// media-server, which has no Node.js. Both projects run every case.

test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,machines,machines.export,terminal,terminal.vms,settings,desktop",
		NEO_MOCK_MACHINES: "1",
	},
});

const MACHINE = "dev-debian-01";

const row = (files: Locator, name: string) =>
	files.getByRole("row", { name, exact: true });
const banner = (files: Locator) =>
	files.getByRole("region", { name: "Remote files" });

/** A click on the machine in the sidebar, or on the phone in the list of places. */
const clickMachine = (files: Locator, name: string, phone: boolean) =>
	phone
		? files
				.getByRole("list", { name: "Machines" })
				.getByRole("link", { name: new RegExp(`^${name}`) })
				.click()
		: files
				.getByRole("navigation", { name: "Machines" })
				.getByRole("button", { name: new RegExp(`^${name}`) })
				.click();

/** Into the machine's home folder, from where Files lists the places. */
async function openMachine(files: Locator, name: string, phone: boolean) {
	await clickMachine(files, name, phone);
	// the phone shows the machine's places first, as a saved server's
	if (phone)
		await files
			.getByRole("list", { name: "Places" })
			.getByRole("link", { name: /^Home/ })
			.click();
}

/** Markdown opens as a preview; "Edit" there brings the editor. */
async function openReadme(page: Page, files: Locator) {
	await row(files, "README.md").dblclick();
	await page
		.getByRole("dialog", { name: "README.md" })
		.getByRole("button", { name: "Edit" })
		.click();
	return files.getByLabel("Contents of README.md");
}

const window_ = (page: Page, app: string) =>
	page.locator(`section.wm-win[data-app="${app}"]`);

/** Shuts the machine down or starts it in the Machines app, which keeps the Files window and its text as they are. */
async function power(page: Page, action: "stop" | "start", phone: boolean) {
	if (phone) await openFromDock(page, "Machines");
	else {
		await expect(page.getByRole("toolbar", { name: "Dock" })).toBeVisible();
		if (!(await window_(page, "machines").isVisible()))
			await page
				.getByRole("toolbar", { name: "Dock" })
				.getByRole("button", { name: /^(Restore )?Machines$/ })
				.last()
				.click();
	}
	const machines = appFrame(page, "machines");
	const entry = machines
		.getByRole("row", { name: new RegExp(MACHINE) })
		.or(machines.locator("article", { hasText: MACHINE }));
	if (action === "start") {
		await entry.getByRole("button", { name: "Start" }).click();
		await expect(entry).toContainText("Running", { timeout: 15_000 });
		return;
	}
	await entry.getByRole("button", { name: `Actions for ${MACHINE}` }).click();
	await page
		.getByRole("menuitem", { name: /^Shut down \(ACPI\)/ })
		.or(page.getByRole("button", { name: /^Shut down \(ACPI\)/ }))
		.first()
		.click();
	if (phone)
		await page
			.getByRole("dialog", { name: `Shut down ${MACHINE}?` })
			.getByRole("button", { name: "Shut down machine" })
			.click();
	await expect(entry).toContainText("Stopped", { timeout: 15_000 });
}

test("a machine's files: from the group, edit and save, the question in /etc, and back", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");
	await openMachine(files, MACHINE, isMobile);
	await expect(banner(files)).toContainText(MACHINE);
	await expect(banner(files)).toContainText("user@");

	const text = await openReadme(page, files);
	await text.fill("changed in the machine\n");
	await files.getByRole("button", { name: "Save", exact: true }).click();
	await expect(
		files.getByRole("button", { name: "Save", exact: true }),
	).toBeDisabled();
	await page.reload();
	await expect(
		appFrame(page, "files").getByLabel("Contents of README.md"),
	).toHaveValue("changed in the machine\n");

	// up from the home folder to the machine's "/", and into /etc
	await files.getByRole("button", { name: "Close the editor" }).click();
	await files.getByRole("button", { name: "Parent folder" }).click();
	await files.getByRole("button", { name: "Parent folder" }).click();
	await row(files, "etc").dblclick();
	await files.getByRole("button", { name: "Actions for hosts" }).click();
	await page
		.getByRole(isMobile ? "button" : "menuitem", { name: /^Rename/ })
		.click();
	await expect(page.getByRole("dialog")).toContainText(
		`This is a system folder of ${MACHINE}, which is running.`,
	);
	await page.keyboard.press("Escape");

	await banner(files)
		.getByRole("button", { name: "Back to your files" })
		.click();
	await expect(banner(files)).toHaveCount(0);
});

test("a machine that is stopped under unsaved text keeps it, and saves after the start", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");
	await openMachine(files, MACHINE, isMobile);
	const text = await openReadme(page, files);
	await text.fill("not saved yet\n");

	await power(page, "stop", isMobile);
	await openFiles(page, isMobile);
	await expect(banner(files)).toContainText(`${MACHINE} is off`);
	await expect(text).toHaveValue("not saved yet\n");
	// (that a save fails meanwhile is not shown here: the mock's stand-in serves a stopped machine's folder all the same)

	await power(page, "start", isMobile);
	await openFiles(page, isMobile);
	await expect(banner(files)).not.toContainText(`${MACHINE} is off`);
	await expect(text).toHaveValue("not saved yet\n");
	await files.getByRole("button", { name: "Save", exact: true }).click();
	await expect(
		files.getByRole("button", { name: "Save", exact: true }),
	).toBeDisabled();
});

/** Back to the Files window that is already open: on the desktop it lies under the Machines window. */
async function openFiles(page: Page, phone: boolean) {
	if (phone) await openFromDock(page, "Files");
	else
		await window_(page, "machines")
			.getByRole("button", { name: "Minimize" })
			.click();
}

test("a machine that is off says so, and 'Start machine' opens its files", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines");
	await power(page, "stop", isMobile);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");
	await clickMachine(files, MACHINE, isMobile);
	await expect(
		files.getByRole("heading", { name: `${MACHINE} is off` }),
	).toBeVisible();
	await expect(files.getByRole("navigation", { name: "Path" })).toHaveCount(0);
	await files.getByRole("button", { name: "Start machine" }).click();
	// the phone then shows the machine's places
	await expect(
		isMobile
			? files.getByRole("list", { name: "Places" })
			: row(files, "README.md"),
	).toBeVisible({ timeout: 30_000 });
});

test("a disk: its page, and 'Export disk…' with that disk", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");
	const machines = files.getByRole(isMobile ? "list" : "navigation", {
		name: "Machines",
	});
	await machines.getByRole("button", { name: `Disks of ${MACHINE}` }).click();
	await machines
		.getByRole(isMobile ? "link" : "button", { name: /^vda/ })
		.click();
	await expect(
		files.getByRole("heading", { name: `${MACHINE} · disk vda` }),
	).toBeVisible();
	await expect(files).toContainText("A disk is one large file, not a folder.");
	await files.getByRole("button", { name: "Export disk…" }).click();
	await expect(
		page.getByRole("dialog", { name: "Export / convert disk" }),
	).toBeVisible();
});

test.describe("with a second server", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: "home,machines,terminal,terminal.vms,settings,desktop",
			NEO_MOCK_MACHINES: "1",
			NEO_MOCK_BOX: "1",
		},
	});

	test("a machine without Node.js says what is missing", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/files");
		const files = appFrame(page, "files");
		await clickMachine(files, "media-server", isMobile);
		await expect(
			files.getByRole("heading", {
				name: "Node.js is not installed in media-server",
			}),
		).toBeVisible({ timeout: 30_000 });
		await expect(
			files.getByRole("button", { name: "Look again" }),
		).toBeVisible();
	});
});
