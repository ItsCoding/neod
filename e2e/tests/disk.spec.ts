import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Disk app (docs/disk.md): Overview with Scan now on the mock host, the Space view (drill down, owners, the three views) and
// the old Settings > Storage address. Both projects. The NAS shares section keeps its own assertions in storage.spec.ts.
test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,machines,docker,terminal,settings,settings.storage,desktop",
	},
});

test("scan now, drill into a folder, follow an owner chip and switch the views", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk");
	const disk = appFrame(page, "disk");

	// Overview: the file systems of the mock host, none scanned yet
	await expect(disk.getByRole("progressbar").first()).toBeVisible();
	await expect(disk.getByText("Not scanned yet").first()).toBeVisible();

	// Scan now runs the job on the mock helper and the Overview shows the result
	await disk.getByRole("button", { name: "Scan now" }).click();
	await expect(disk.getByText(/^Scanned /).first()).toBeVisible({
		timeout: 30_000,
	});
	await disk
		.getByRole("link", { name: "See what uses the space" })
		.first()
		.click();

	// Space: the treemap is the default view, the list is beside it
	await expect(disk.getByRole("img", { name: /^Treemap of / })).toBeVisible();
	const list = disk.getByRole("tree", { name: /^Biggest items in / });
	await expect(list).toBeVisible();

	// drill down: / > var > lib
	await list.getByRole("link", { name: "var", exact: true }).click();
	await expect(
		disk.getByRole("tree", { name: "Biggest items in /var" }),
	).toBeVisible();
	await disk
		.getByRole("tree", { name: "Biggest items in /var" })
		.getByRole("link", { name: "lib", exact: true })
		.click();
	const lib = disk.getByRole("tree", { name: "Biggest items in /var/lib" });
	await expect(lib).toBeVisible();
	await expect(
		disk.getByRole("navigation", { name: "Folder" }).getByText("lib"),
	).toBeVisible();

	// the address names the folder (root and path are one encoded segment each): a reload comes back to it
	await page.reload();
	await expect(
		appFrame(page, "disk").getByRole("tree", {
			name: "Biggest items in /var/lib",
		}),
	).toBeVisible();

	// an owner chip links to the app that owns the folder: Docker's root is Docker's
	const chip = appFrame(page, "disk")
		.getByRole("tree", { name: "Biggest items in /var/lib" })
		.getByRole("link", { name: /Docker images/ })
		.first();
	await expect(chip).toBeVisible();
	await chip.click();
	await expect(appFrame(page, "docker")).toBeVisible();
});

test("the three views of the Space view, remembered on the device", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk");
	const disk = appFrame(page, "disk");
	await disk.getByRole("button", { name: "Scan now" }).click();
	await expect(disk.getByText(/^Scanned /).first()).toBeVisible({
		timeout: 30_000,
	});
	await gotoApp(page, "/disk/space");
	await expect(disk.getByRole("img", { name: /^Treemap of / })).toBeVisible();

	await disk.getByRole("button", { name: "Sunburst" }).click();
	await expect(disk.getByRole("img", { name: /^Sunburst of / })).toBeVisible();
	await disk.getByRole("button", { name: "List" }).click();
	await expect(disk.getByRole("img")).toHaveCount(0);
	await expect(
		disk.getByRole("tree", { name: /^Biggest items in / }),
	).toBeVisible();

	// a reload opens the view chosen last
	await page.reload();
	await expect(appFrame(page, "disk")).toBeVisible();
	await expect(
		appFrame(page, "disk").getByRole("button", { name: "List" }),
	).toHaveAttribute("aria-pressed", "true");
});

test("/settings/storage lands in the Disk app, on the NAS shares", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/settings/storage");
	const disk = appFrame(page, "disk");
	await expect(disk).toBeVisible();
	await expect(disk.getByText("No NAS share yet")).toBeVisible();
	await expect(appFrame(page, "settings")).toHaveCount(0);
});

test("Mounts became Drives: the section is in the sidebar and the old address redirects", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk");
	const disk = appFrame(page, "disk");
	await expect(
		disk.getByRole("link", { name: "Drives" }).first(),
	).toBeVisible();
	await expect(disk.getByRole("link", { name: "Mounts" })).toHaveCount(0);

	await page.goto("/disk/mounts");
	await expect(appFrame(page, "disk")).toBeVisible();
	await expect(page).toHaveURL(/\/disk\/drives$/);
	await expect(
		appFrame(page, "disk").getByRole("region", { name: "Drives" }),
	).toBeVisible();

	// the old Settings > Storage section lands there too
	await page.goto("/settings/storage/mounts");
	await expect(page).toHaveURL(/\/disk\/drives$/);
	await expect(
		appFrame(page, "disk").getByRole("region", { name: "Drives" }),
	).toBeVisible();
});

test.describe("a scan that takes a while (the mock host walks for 4 seconds)", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES:
				"home,machines,docker,terminal,settings,settings.storage,desktop",
			NEO_MOCK_DISK_SCAN_MS: "4000",
		},
	});

	test("Scan now in the Space view shows the progress and then the graphs, without leaving the page or reopening the app", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk/space");
		const disk = appFrame(page, "disk");
		await expect(disk.getByText(/has not been scanned yet/)).toBeVisible();
		await disk.getByRole("button", { name: "Scan now" }).first().click();

		// the state is there at once, then the bar moves with the counts of the walk
		const bar = disk.getByRole("progressbar", { name: "Scan progress" });
		await expect(bar).toBeVisible();
		await expect(disk.getByText(/counted, .* entries, now in/)).toBeVisible({
			timeout: 15_000,
		});
		await expect
			.poll(async () => Number(await bar.getAttribute("aria-valuenow")), {
				timeout: 15_000,
			})
			.toBeGreaterThan(0);

		// the job ends: the pictures appear on this page, no navigation, no reload
		await expect(disk.getByRole("img", { name: /^Treemap of / })).toBeVisible({
			timeout: 30_000,
		});
		await expect(bar).toHaveCount(0);
	});
});

test("the treemap nests folders and shows a card on hover; the list is a tree that opens with the keys", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk");
	const disk = appFrame(page, "disk");
	await disk.getByRole("button", { name: "Scan now" }).click();
	await expect(disk.getByText(/^Scanned /).first()).toBeVisible({
		timeout: 30_000,
	});
	await gotoApp(page, "/disk/space");

	// folders inside folders: /var is a group with a header, /var/lib is drawn inside it
	const chart = disk.getByRole("img", { name: /^Treemap of / });
	const varCell = chart.locator('[data-path="/var"]');
	await expect(varCell.locator(".dsk-cell-head")).toBeVisible();
	await expect(chart.locator('[data-path="/var/lib"]')).toBeVisible();

	// a card with the facts of the cell follows the pointer, and does not stop the click
	await varCell.hover({ position: { x: 12, y: 8 } });
	const card = disk.getByRole("tooltip");
	await expect(card).toBeVisible();
	await expect(card).toContainText("/var");
	await expect(card).toContainText("of the scan");
	await expect(card).toContainText("entries inside");

	// the sunburst has the same card
	await disk.getByRole("button", { name: "Sunburst" }).click();
	const arc = disk
		.getByRole("img", { name: /^Sunburst of / })
		.locator("path[data-path]")
		.last();
	await arc.hover();
	await expect(disk.getByRole("tooltip")).toContainText("of its folder");

	// the list: a tree; Right opens a folder (its items come with the request), Down moves, Left closes, Enter zooms in
	await disk.getByRole("button", { name: "List" }).click();
	const tree = disk.getByRole("tree", { name: /^Biggest items in / });
	const row = tree.locator('[role="treeitem"][data-path="/var"]');
	await row.focus();
	await page.keyboard.press("ArrowRight");
	await expect(row).toHaveAttribute("aria-expanded", "true");
	await expect(
		tree.locator('[role="treeitem"][data-path="/var/lib"]'),
	).toBeVisible();
	await page.keyboard.press("ArrowDown");
	await expect(
		tree.locator('[role="treeitem"][data-path="/var/lib"]'),
	).toBeFocused();
	await page.keyboard.press("ArrowLeft");
	await expect(row).toBeFocused();
	await page.keyboard.press("ArrowLeft");
	await expect(row).toHaveAttribute("aria-expanded", "false");
	await page.keyboard.press("Enter");
	await expect(
		disk.getByRole("tree", { name: "Biggest items in /var" }),
	).toBeVisible();
});
