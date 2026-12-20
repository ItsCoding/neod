import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Disk > Drives on the mock host (read only): one card per physical drive with its lock line, the partition bar and the table of
// partitions, the Removable group that appears while a USB stick is plugged in (`NEO_MOCK_DRIVES=usb`), the NAS shares below, and the
// old Mounts address. Both projects (desktop and phone).
const FEATURES =
	"home,machines,docker,terminal,settings,settings.storage,desktop";

test.describe("with nothing plugged in", () => {
	test.use({ serverEnv: { NEO_FEATURES: FEATURES } });

	test("a card per drive with the lock line, the bar and the table; no Removable group; NAS shares below", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk/drives");
		const disk = appFrame(page, "disk");

		// the system NVMe: locked, three partitions, a bar of the same three
		const nvme = disk
			.locator(".card")
			.filter({ hasText: "Samsung SSD 970 EVO Plus 500GB" });
		await expect(nvme.getByText("nvme0n1 · NVMe · 500 GB")).toBeVisible();
		await expect(nvme.getByText("Holds the system")).toBeVisible();
		await expect(
			nvme.getByRole("img", { name: /^Samsung SSD 970/ }),
		).toBeVisible();
		const table = nvme.getByRole("table", { name: /^Partitions of / });
		await expect(table.getByRole("row")).toHaveCount(4);
		await expect(table.getByText("nvme0n1p2")).toBeVisible();
		await expect(table.getByText("ext4")).toBeVisible();
		await expect(table.getByText("Swap", { exact: true })).toBeVisible();
		await expect(table.getByText("118 GB (26 %)")).toBeVisible();

		// the data disk holds the machines' disks; the spare one is not in use
		await expect(
			disk
				.locator(".card")
				.filter({ hasText: "WDC WD20EFRX" })
				.getByText("Holds the disks of the machines"),
		).toBeVisible();
		const spare = disk.locator(".card").filter({ hasText: "ST4000VN006" });
		await expect(spare.getByText("Not in use")).toBeVisible();
		await expect(spare.getByText("Can be changed")).toBeVisible();

		await expect(disk.getByRole("region", { name: "Removable" })).toHaveCount(
			0,
		);

		// the NAS shares are listed below the drives, with the way to manage them
		const shares = disk.getByRole("region", { name: "NAS shares" });
		await expect(shares).toBeVisible();
		await expect(shares.getByText("No NAS share is mounted.")).toBeVisible();
		await expect(
			shares.getByRole("link", { name: "Manage NAS shares" }),
		).toHaveAttribute("href", "/disk/nas");
		const drives = await disk
			.getByRole("region", { name: "Drives" })
			.boundingBox();
		const below = await shares.boundingBox();
		expect((below?.y ?? 0) > (drives?.y ?? 0)).toBe(true);
	});

	test("the table stays inside the screen: on the phone the partitions wrap into blocks", async ({
		page,
		server,
	}, testInfo) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk/drives");
		const disk = appFrame(page, "disk");
		const table = disk.getByRole("table", { name: /^Partitions of Samsung/ });
		await expect(table).toBeVisible();
		const box = await table.boundingBox();
		const width = page.viewportSize()?.width ?? 0;
		expect(box?.width ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(width);
		expect((box?.x ?? -1) >= 0).toBe(true);
		if (testInfo.project.name === "phone") {
			// a row is a block: the mount point is under the partition, not beside it
			const row = table.getByRole("row").nth(2);
			const name = await row.getByText("nvme0n1p2").boundingBox();
			const mount = await row.getByText("/", { exact: true }).boundingBox();
			expect((mount?.y ?? 0) > (name?.y ?? 0)).toBe(true);
		}
	});
});

test.describe("with a USB stick plugged in", () => {
	test.use({ serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_DRIVES: "usb" } });

	test("the Removable group shows the stick; it is not locked", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/disk/drives");
		const disk = appFrame(page, "disk");
		const group = disk.getByRole("region", { name: "Removable" });
		await expect(group).toBeVisible();
		const stick = group
			.locator(".card")
			.filter({ hasText: "SanDisk Ultra Fit" });
		await expect(stick.getByText("sdc · USB · 32 GB")).toBeVisible();
		await expect(stick.getByText("Removable", { exact: true })).toBeVisible();
		await expect(stick.getByText("Can be changed")).toBeVisible();
		await expect(stick.getByText("TRAVEL")).toBeVisible();
		await expect(stick.getByText("exfat")).toBeVisible();
		// the internal drives stay in their own group
		await expect(
			disk
				.getByRole("region", { name: "Drives" })
				.getByText("Samsung SSD 970 EVO Plus 500GB", { exact: true }),
		).toBeVisible();
		await expect(
			disk
				.getByRole("region", { name: "Drives" })
				.getByText("SanDisk Ultra Fit"),
		).toHaveCount(0);
	});
});
