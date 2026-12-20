import type { Drive, DriveList, DrivePartition, Filesystem } from "@neo/shared";
import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { createJobWatch } from "@/test/job-watch";
import { renderNative } from "@/test/render-native";

const api = vi.hoisted(() => ({
	jobs: { watch: { subscribe: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	host: { info: { query: vi.fn() } },
	machines: { storage: { get: { query: vi.fn() }, set: { mutate: vi.fn() } } },
	storage: { mounts: { list: { query: vi.fn() } } },
	disk: {
		filesystems: { query: vi.fn() },
		drives: { query: vi.fn() },
		latest: { query: vi.fn() },
		history: { query: vi.fn() },
		scan: {
			start: { mutate: vi.fn() },
			stop: { mutate: vi.fn() },
			status: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const GB = 1e9;
const FEATURES = [
	"home",
	"settings",
	"settings.storage",
	"machines",
	"docker",
	"terminal",
] as const;

const part = (
	over: Partial<DrivePartition> & Pick<DrivePartition, "path" | "number">,
): DrivePartition => ({
	start: 1_048_576,
	sizeBytes: 100 * GB,
	fsType: "ext4",
	label: null,
	uuid: null,
	mountpoints: [],
	usedBytes: null,
	use: [],
	...over,
});

const NVME: Drive = {
	id: "wwn-eui.1",
	path: "/dev/nvme0n1",
	model: "Samsung SSD 970 EVO Plus 500GB",
	vendor: null,
	serial: "S1",
	bus: "nvme",
	sizeBytes: 500 * GB,
	removable: false,
	readOnly: false,
	table: "gpt",
	partitions: [
		part({
			path: "/dev/nvme0n1p1",
			number: 1,
			sizeBytes: 0.5 * GB,
			fsType: "vfat",
			label: "EFI",
			mountpoints: ["/boot/efi"],
			usedBytes: 0.006 * GB,
			use: ["system", "mounted"],
		}),
		part({
			path: "/dev/nvme0n1p2",
			number: 2,
			sizeBytes: 460 * GB,
			mountpoints: ["/"],
			usedBytes: 115 * GB,
			use: ["system", "mounted"],
		}),
		part({
			path: "/dev/nvme0n1p3",
			number: 3,
			sizeBytes: 8 * GB,
			fsType: "swap",
			use: ["swap"],
		}),
	],
	use: ["system", "mounted", "swap"],
	changeable: false,
	lockedReason: "Holds the system",
};
const SPARE: Drive = {
	id: "st4000",
	path: "/dev/sdb",
	model: "ST4000VN006",
	vendor: "ATA",
	serial: "Z1",
	bus: "sata",
	sizeBytes: 4000 * GB,
	removable: false,
	readOnly: false,
	table: "gpt",
	partitions: [
		part({ path: "/dev/sdb1", number: 1, sizeBytes: 3990 * GB, label: "old" }),
	],
	use: [],
	changeable: true,
	lockedReason: null,
};
const STICK: Drive = {
	id: "sandisk",
	path: "/dev/sdc",
	model: "Ultra Fit",
	vendor: "SanDisk",
	serial: "4C",
	bus: "usb",
	sizeBytes: 32 * GB,
	removable: true,
	readOnly: false,
	table: "dos",
	partitions: [
		part({
			path: "/dev/sdc1",
			number: 1,
			sizeBytes: 31 * GB,
			fsType: "exfat",
			label: "TRAVEL",
		}),
	],
	use: [],
	changeable: true,
	lockedReason: null,
};
const READER: Drive = {
	id: "reader",
	path: "/dev/sdd",
	model: "Card Reader",
	vendor: null,
	serial: null,
	bus: "usb",
	sizeBytes: 0,
	removable: true,
	readOnly: false,
	table: null,
	partitions: [],
	use: [],
	changeable: false,
	lockedReason: "There is no medium in this drive",
};

const list = (...drives: Drive[]): DriveList => ({ drives, at: 1 });

const nas = (): Filesystem => ({
	mount: "/mnt/neo/media",
	device: "nas.example.org:/export/media",
	fsType: "nfs",
	kind: "nas",
	sizeBytes: 4000 * GB,
	usedBytes: 1000 * GB,
	freeBytes: 3000 * GB,
	usedPercent: 25,
});

const watch = createJobWatch();

beforeEach(() => {
	vi.resetAllMocks();
	watch.reset();
	api.jobs.watch.subscribe.mockImplementation(watch.subscribe);
	localStorage.clear();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.host.info.query.mockResolvedValue({ hostname: "host", os: "debian" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.machines.storage.get.query.mockResolvedValue({ reservePercent: 10 });
	api.disk.filesystems.query.mockResolvedValue([nas()]);
	api.disk.scan.status.query.mockResolvedValue({ running: null, roots: [] });
	api.disk.drives.query.mockResolvedValue(list(NVME, SPARE));
});

describe("Disk > Drives", () => {
	it("is a card per drive with model, device, bus and size, and the lock line", async () => {
		renderNative("/disk/drives", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		const system = (
			await within(win).findByText(/Samsung SSD 970/, {
				selector: ".card-title",
			})
		).closest(".card") as HTMLElement;
		expect(within(system).getByText("nvme0n1 · NVMe · 500 GB")).toBeTruthy();
		expect(within(system).getByText("Holds the system")).toBeTruthy();
		expect(within(system).queryByText("Not in use")).toBeNull();
		const spare = (
			await within(win).findByText(/ATA ST4000VN006/, {
				selector: ".card-title",
			})
		).closest(".card") as HTMLElement;
		expect(within(spare).getByText("sdb · SATA · 4 TB")).toBeTruthy();
		expect(within(spare).getByText("Not in use")).toBeTruthy();
		expect(within(spare).getByText("Can be changed")).toBeTruthy();
	});

	it("shows the partition bar and the table: partition, mount point, type, size, used", async () => {
		renderNative("/disk/drives", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		const table = await within(win).findByRole("table", {
			name: /Partitions of Samsung SSD 970/,
		});
		expect(
			within(table)
				.getAllByRole("columnheader")
				.map((h) => h.textContent),
		).toEqual(["Partition", "Mount point", "Type", "Size", "Used"]);
		const rows = within(table).getAllByRole("row");
		expect(rows).toHaveLength(4);
		expect(within(rows[2] as HTMLElement).getByText("nvme0n1p2")).toBeTruthy();
		expect(within(rows[2] as HTMLElement).getByText("/")).toBeTruthy();
		expect(within(rows[2] as HTMLElement).getByText("460 GB")).toBeTruthy();
		expect(
			within(rows[2] as HTMLElement).getByText("115 GB (25 %)"),
		).toBeTruthy();
		expect(within(rows[3] as HTMLElement).getByText("Swap")).toBeTruthy();
		const bar = within(win).getByRole("img", {
			name: /^Samsung SSD 970 EVO Plus 500GB: nvme0n1p1 500 MB/,
		});
		expect(bar.querySelectorAll("i").length).toBeGreaterThanOrEqual(3);
	});

	it("has no Removable group while nothing is plugged in, and shows it when a drive is", async () => {
		renderNative("/disk/drives", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		await within(win).findByText(/Samsung SSD 970/, {
			selector: ".card-title",
		});
		expect(
			within(win).queryByRole("heading", { name: /^Removable/ }),
		).toBeNull();
	});

	it("lists a plugged-in drive under Removable with its badge; a card reader without a medium says so", async () => {
		api.disk.drives.query.mockResolvedValue(list(NVME, STICK, READER));
		renderNative("/disk/drives", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		const group = await within(win).findByRole("region", { name: "Removable" });
		const stick = within(group)
			.getByText(/SanDisk Ultra Fit/, { selector: ".card-title" })
			.closest(".card") as HTMLElement;
		expect(within(stick).getByText("Removable")).toBeTruthy();
		expect(within(stick).getByText("sdc · USB · 32 GB")).toBeTruthy();
		expect(within(stick).getByText("TRAVEL")).toBeTruthy();
		expect(within(stick).queryByText("Not in use")).toBeNull();
		const reader = within(group)
			.getByText(/Card Reader/, { selector: ".card-title" })
			.closest(".card") as HTMLElement;
		expect(within(reader).getByText("sdd · USB · No medium")).toBeTruthy();
		expect(
			within(reader).getByText("There is no medium in this drive"),
		).toBeTruthy();
		expect(within(reader).queryByRole("table")).toBeNull();
	});

	it("lists the NAS shares below the drives, with the link to NAS shares", async () => {
		renderNative("/disk/drives", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		const shares = await within(win).findByRole("region", {
			name: "NAS shares",
		});
		expect(await within(shares).findByText("/mnt/neo/media")).toBeTruthy();
		expect(
			within(shares)
				.getByRole("link", { name: "Manage NAS shares" })
				.getAttribute("href"),
		).toBe("/disk/nas");
		const drives = within(win).getByRole("region", { name: "Drives" });
		expect(
			drives.compareDocumentPosition(shares) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("says so when no NAS share is mounted, and offers no link without the storage feature", async () => {
		api.disk.filesystems.query.mockResolvedValue([]);
		renderNative("/disk/drives", {
			device: "desktop",
			features: ["home", "settings"],
		});
		const win = await screen.findByRole("region", { name: /^Disk/ });
		expect(
			await within(win).findByText("No NAS share is mounted."),
		).toBeTruthy();
		expect(
			within(win).queryByRole("link", { name: "Manage NAS shares" }),
		).toBeNull();
	});

	it("an error is a banner, not an empty page", async () => {
		api.disk.drives.query.mockRejectedValue(
			new Error("lsblk could not list the drives"),
		);
		renderNative("/disk/drives", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Disk/ });
		expect(
			await within(win).findByText("Could not read the drives"),
		).toBeTruthy();
	});

	it("is a full-screen page on the phone with the same cards and no accessibility violations", async () => {
		api.disk.drives.query.mockResolvedValue(list(NVME, STICK));
		const { container } = renderNative("/disk/drives", {
			device: "phone",
			features: FEATURES,
		});
		const app = await screen.findByTestId("phone-shell");
		expect(
			await within(app).findByText(/Samsung SSD 970/, {
				selector: ".card-title",
			}),
		).toBeTruthy();
		expect(within(app).getByRole("region", { name: "Removable" })).toBeTruthy();
		expect(within(app).getAllByRole("table").length).toBe(2);
		expect((await axe(container)).violations).toEqual([]);
	});
});
