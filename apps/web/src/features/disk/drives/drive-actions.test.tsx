import {
	type Drive,
	type DriveList,
	type DrivePartition,
	driveLayoutDigest,
} from "@neo/shared";
import type { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { createJobWatch } from "@/test/job-watch";
import { renderNative } from "@/test/render-native";
import { bytesOfGb } from "./PartitionDialog";

const api = vi.hoisted(() => ({
	jobs: { watch: { subscribe: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	machines: { storage: { get: { query: vi.fn() }, set: { mutate: vi.fn() } } },
	storage: { mounts: { list: { query: vi.fn() } } },
	files: { home: { query: vi.fn() } },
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
		drive: {
			mount: { mutate: vi.fn() },
			unmount: { mutate: vi.fn() },
			eject: { mutate: vi.fn() },
			format: { mutate: vi.fn() },
			partition: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const GB = 1e9;
const FEATURES = ["home", "settings", "settings.storage", "machines"] as const;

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
	id: "wwn-nvme",
	path: "/dev/nvme0n1",
	model: "Samsung SSD 970",
	vendor: null,
	serial: "S1",
	bus: "nvme",
	sizeBytes: 500 * GB,
	removable: false,
	readOnly: false,
	table: "gpt",
	partitions: [
		part({
			path: "/dev/nvme0n1p2",
			number: 2,
			sizeBytes: 460 * GB,
			mountpoints: ["/"],
			use: ["system", "mounted"],
		}),
	],
	use: ["system", "mounted"],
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
const stick = (over: Partial<Drive> = {}, p: Partial<DrivePartition> = {}) =>
	({
		id: "sandisk",
		path: "/dev/sdc",
		model: "Ultra Fit",
		vendor: "SanDisk",
		serial: "4C",
		bus: "usb",
		sizeBytes: 32 * GB,
		removable: true,
		readOnly: false,
		table: "gpt",
		partitions: [
			part({
				path: "/dev/sdc1",
				number: 1,
				sizeBytes: 31 * GB,
				fsType: "exfat",
				label: "TRAVEL",
				...p,
			}),
		],
		use: [],
		changeable: true,
		lockedReason: null,
		...over,
	}) as Drive;
const MOUNTED = stick(
	{
		use: ["mounted"],
		changeable: false,
		lockedReason: "A partition is mounted at /media/neo/TRAVEL",
	},
	{
		mountpoints: ["/media/neo/TRAVEL"],
		use: ["mounted"],
		usedBytes: 5 * GB,
	},
);
const ELSEWHERE = stick(
	{
		use: ["mounted"],
		changeable: false,
		lockedReason: "A partition is mounted at /srv/data",
	},
	{ mountpoints: ["/srv/data"], use: ["mounted"] },
);

/** What the page sends as `expect` for the stick: the digest of the drive as listed (mounts and use are not part of it). */
const SEEN = driveLayoutDigest(stick());

const list = (
	formats?: DriveList["formats"],
	...drives: Drive[]
): DriveList => ({
	drives,
	at: 1,
	...(formats ? { formats } : {}),
});

const watch = createJobWatch();

beforeEach(() => {
	vi.resetAllMocks();
	watch.reset();
	api.jobs.watch.subscribe.mockImplementation(watch.subscribe);
	localStorage.clear();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.totp.status.query.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	api.host.info.query.mockResolvedValue({ hostname: "host", os: "debian" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.machines.storage.get.query.mockResolvedValue({ reservePercent: 10 });
	api.disk.filesystems.query.mockResolvedValue([]);
	api.disk.scan.status.query.mockResolvedValue({ running: null, roots: [] });
	api.files.home.query.mockResolvedValue({
		home: "/home/x",
		user: "x",
		maxUploadBytes: 1,
		places: [],
	});
	api.disk.drive.mount.mutate.mockResolvedValue({
		mountPoint: "/media/neo/TRAVEL",
	});
	api.disk.drive.unmount.mutate.mockResolvedValue({ ok: true });
	api.disk.drive.eject.mutate.mockResolvedValue({ poweredOff: true });
	api.disk.drive.format.mutate.mockResolvedValue({ ok: true });
	api.disk.drive.partition.mutate.mockResolvedValue({ partitions: [] });
});

let client: QueryClient;
const queryClient = () => client;

const open = async (
	drives: Drive[],
	formats: DriveList["formats"] | "none" = ["ext4", "exfat", "vfat"],
	device: "desktop" | "phone" = "desktop",
) => {
	api.disk.drives.query.mockResolvedValue(
		list(formats === "none" ? undefined : formats, ...drives),
	);
	client = renderNative("/disk/drives", {
		device,
		features: FEATURES,
	}).queryClient;
	const root =
		device === "desktop"
			? await screen.findByRole("region", { name: /^Disk/ })
			: await screen.findByTestId("phone-shell");
	await within(root).findByText(/Samsung SSD 970|Ultra Fit|ST4000/, {
		selector: ".card-title",
	});
	return root;
};
const cardOf = (root: HTMLElement, title: RegExp) =>
	within(root)
		.getByText(title, { selector: ".card-title" })
		.closest(".card") as HTMLElement;

describe("which buttons a drive gets", () => {
	it("the system drive: its reason and no button", async () => {
		const root = await open([NVME]);
		const card = cardOf(root, /Samsung/);
		expect(within(card).getByText("Holds the system")).toBeTruthy();
		expect(within(card).queryAllByRole("button")).toEqual([]);
		expect(within(card).queryByRole("link")).toBeNull();
	});

	it("an unused internal disk: Format and Partition, for the drive and for each partition; no Mount, no Eject", async () => {
		const root = await open([SPARE]);
		const card = cardOf(root, /ST4000/);
		expect(
			within(card).getByRole("button", { name: "Format sdb" }),
		).toBeTruthy();
		expect(
			within(card).getByRole("button", { name: "Partition sdb" }),
		).toBeTruthy();
		expect(
			within(card).getByRole("button", { name: "Format sdb1" }),
		).toBeTruthy();
		expect(within(card).queryByRole("button", { name: /^Mount/ })).toBeNull();
		expect(within(card).queryByRole("button", { name: /^Eject/ })).toBeNull();
	});

	it("a stick that is plugged in: Mount, Eject, Format and Partition", async () => {
		const root = await open([stick()]);
		const card = cardOf(root, /Ultra Fit/);
		for (const name of [
			"Mount sdc1",
			"Eject sdc",
			"Format sdc",
			"Partition sdc",
		])
			expect(within(card).getByRole("button", { name }), name).toBeTruthy();
		expect(within(card).queryByRole("button", { name: /^Unmount/ })).toBeNull();
	});

	it("a stick neod mounted: Open in Files, Unmount, Eject, and no Format or Partition", async () => {
		const root = await open([MOUNTED]);
		const card = cardOf(root, /Ultra Fit/);
		const link = within(card).getByRole("link", { name: "Open in Files" });
		expect(link.getAttribute("href")).toBe(
			"/files?path=%2Fmedia%2Fneo%2FTRAVEL",
		);
		expect(
			within(card).getByRole("button", { name: "Unmount sdc1" }),
		).toBeTruthy();
		expect(
			within(card).getByRole("button", { name: "Eject sdc" }),
		).toBeTruthy();
		expect(
			within(card).queryByRole("button", { name: /^Format|^Partition/ }),
		).toBeNull();
		expect(within(card).queryByRole("button", { name: /^Mount/ })).toBeNull();
		expect(within(card).getByText(/Unmount every partition/)).toBeTruthy();
	});

	it("a stick mounted by someone else: its reason and no button", async () => {
		const root = await open([ELSEWHERE]);
		const card = cardOf(root, /Ultra Fit/);
		expect(
			within(card).getByText("A partition is mounted at /srv/data"),
		).toBeTruthy();
		expect(within(card).queryAllByRole("button")).toEqual([]);
	});

	it("a partition neod cannot mount says so instead of a button", async () => {
		const root = await open([stick({}, { fsType: "ntfs" })]);
		const card = cardOf(root, /Ultra Fit/);
		expect(within(card).getByTestId("not-mountable").textContent).toMatch(
			/ntfs/,
		);
		expect(within(card).queryByRole("button", { name: /^Mount/ })).toBeNull();
	});
});

describe("mount, unmount, eject", () => {
	it("Mount asks the server for that partition of that drive and reads the drives again", async () => {
		const user = userEvent.setup();
		const root = await open([stick()]);
		const before = api.disk.drives.query.mock.calls.length;
		await user.click(within(root).getByRole("button", { name: "Mount sdc1" }));
		expect(api.disk.drive.mount.mutate).toHaveBeenCalledWith({
			partition: "/dev/sdc1",
			driveId: "sandisk",
			expect: SEEN,
		});
		expect(
			await screen.findByText("Mounted sdc1 at /media/neo/TRAVEL"),
		).toBeTruthy();
		await waitFor(() =>
			expect(api.disk.drives.query.mock.calls.length).toBeGreaterThan(before),
		);
	});

	it("Unmount and Eject; Eject says it is safe to unplug", async () => {
		const user = userEvent.setup();
		const root = await open([MOUNTED]);
		await user.click(
			within(root).getByRole("button", { name: "Unmount sdc1" }),
		);
		expect(api.disk.drive.unmount.mutate).toHaveBeenCalledWith({
			partition: "/dev/sdc1",
			driveId: "sandisk",
			expect: SEEN,
		});
		await screen.findByText("Unmounted sdc1");
		await user.click(within(root).getByRole("button", { name: "Eject sdc" }));
		expect(api.disk.drive.eject.mutate).toHaveBeenCalledWith({
			driveId: "sandisk",
			expect: SEEN,
		});
		expect(
			await screen.findByText(/Safe to unplug SanDisk Ultra Fit/),
		).toBeTruthy();
	});

	it("a refusal is a message with the reason, not a silent failure", async () => {
		const user = userEvent.setup();
		api.disk.drive.unmount.mutate.mockRejectedValue(
			trpcError(
				"Something is still using this drive. Close it there and try again.",
				"CONFLICT",
			),
		);
		const root = await open([MOUNTED]);
		await user.click(
			within(root).getByRole("button", { name: "Unmount sdc1" }),
		);
		expect(await screen.findByText("Could not unmount sdc1")).toBeTruthy();
		expect(await screen.findByText(/still using this drive/)).toBeTruthy();
	});
});

describe("Format", () => {
	const openFormat = async (
		drives: Drive[],
		formats?: DriveList["formats"] | "none",
	) => {
		const user = userEvent.setup();
		const root = await open(drives, formats);
		await user.click(within(root).getByRole("button", { name: "Format sdc" }));
		const dialog = await screen.findByRole("dialog", { name: /Format sdc/ });
		return { user, dialog };
	};

	it("says what is erased and keeps Format off until the device name is typed", async () => {
		const { user, dialog } = await openFormat([stick()]);
		expect(within(dialog).getByText("Everything on it is erased")).toBeTruthy();
		const erased = within(dialog).getByRole("list", { name: "What is erased" });
		expect(within(erased).getByText(/sdc1 TRAVEL: exfat, 31 GB/)).toBeTruthy();
		const format = within(dialog).getByRole("button", { name: "Format" });
		expect((format as HTMLButtonElement).disabled).toBe(true);
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"sdb",
		);
		expect((format as HTMLButtonElement).disabled).toBe(true);
		await user.clear(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
		);
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		expect((format as HTMLButtonElement).disabled).toBe(false);
	});

	it("sends the typed name, the file system and the label, and asks for the sign-in when the server does", async () => {
		api.disk.drive.format.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ ok: true });
		const { user, dialog } = await openFormat([stick()]);
		await user.selectOptions(
			within(dialog).getByLabelText("File system"),
			"ext4",
		);
		await user.type(within(dialog).getByLabelText(/^Label/), "backup");
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		await user.click(within(dialog).getByRole("button", { name: "Format" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.disk.drive.format.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.disk.drive.format.mutate).toHaveBeenLastCalledWith({
			target: "/dev/sdc",
			driveId: "sandisk",
			expect: SEEN,
			fs: "ext4",
			label: "backup",
			confirm: "erase sdc",
		});
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
		expect(
			await screen.findByText(/Formatted sdc as ext4 \(backup\)/),
		).toBeTruthy();
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: /Format sdc/ })).toBeNull(),
		);
	});

	it("sends the digest of the drive as it was when the dialog opened, even when the list changes under it (a swapped card)", async () => {
		const { user, dialog } = await openFormat([stick()]);
		// the next read of the drives shows another medium of the same name
		api.disk.drives.query.mockResolvedValue(
			list(["ext4", "exfat", "vfat"], stick({}, { sizeBytes: 30 * GB })),
		);
		await act(async () => {
			await queryClient().invalidateQueries({ queryKey: ["disk", "drives"] });
		});
		const erased = within(dialog).getByRole("list", { name: "What is erased" });
		await waitFor(() =>
			expect(
				within(erased).getByText(/sdc1 TRAVEL: exfat, 30 GB/),
			).toBeTruthy(),
		);
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		await user.click(within(dialog).getByRole("button", { name: "Format" }));
		await waitFor(() =>
			expect(api.disk.drive.format.mutate).toHaveBeenCalledTimes(1),
		);
		expect(api.disk.drive.format.mutate).toHaveBeenCalledWith(
			expect.objectContaining({
				expect: SEEN,
			}),
		);
		expect(SEEN).not.toBe(driveLayoutDigest(stick({}, { sizeBytes: 30 * GB })));
	});

	it("formats one partition when the row's Format is used", async () => {
		const user = userEvent.setup();
		const root = await open([stick()]);
		await user.click(within(root).getByRole("button", { name: "Format sdc1" }));
		const dialog = await screen.findByRole("dialog", { name: /Format sdc1/ });
		expect(
			within(dialog).getByText("A partition of SanDisk Ultra Fit"),
		).toBeTruthy();
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		await user.click(within(dialog).getByRole("button", { name: "Format" }));
		await waitFor(() =>
			expect(api.disk.drive.format.mutate).toHaveBeenCalled(),
		);
		expect(api.disk.drive.format.mutate.mock.calls[0]?.[0]).toMatchObject({
			target: "/dev/sdc1",
		});
	});

	it("a dot in a FAT32 label is refused in the form, and the help line says so; ext4 keeps the dot", async () => {
		const { user, dialog } = await openFormat([stick()]);
		expect(within(dialog).getByText(/FAT32 labels have no dot/)).toBeTruthy();
		await user.type(within(dialog).getByLabelText(/^Label/), "MY.DISK");
		await user.selectOptions(
			within(dialog).getByLabelText("File system"),
			"vfat",
		);
		expect(
			within(dialog).getByText(/FAT32 labels cannot hold a dot/),
		).toBeTruthy();
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Format",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		await user.selectOptions(
			within(dialog).getByLabelText("File system"),
			"ext4",
		);
		expect(within(dialog).queryByText(/cannot hold a dot/)).toBeNull();
	});

	it("an exFAT label of 12 characters is refused in the form: exFAT labels are at most 11", async () => {
		const { user, dialog } = await openFormat([stick()]);
		await user.selectOptions(
			within(dialog).getByLabelText("File system"),
			"exfat",
		);
		await user.type(within(dialog).getByLabelText(/^Label/), "x".repeat(12));
		expect(
			within(dialog).getByText(/exFAT labels are at most 11/),
		).toBeTruthy();
	});

	it("a label that does not fit the file system is refused in the form", async () => {
		const { user, dialog } = await openFormat([stick()]);
		await user.selectOptions(
			within(dialog).getByLabelText("File system"),
			"vfat",
		);
		await user.type(within(dialog).getByLabelText(/^Label/), "x".repeat(12));
		expect(
			within(dialog).getByText(/FAT32 labels are at most 11/),
		).toBeTruthy();
		await user.clear(within(dialog).getByLabelText(/^Label/));
		await user.type(within(dialog).getByLabelText(/^Label/), "my stick");
		expect(within(dialog).getByText(/Use letters, digits/)).toBeTruthy();
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Format",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("offers only the file systems the host can make, and says why the others are missing", async () => {
		const { dialog } = await openFormat([stick()], ["ext4"]);
		const select = within(dialog).getByLabelText(
			"File system",
		) as HTMLSelectElement;
		expect([...select.options].map((o) => o.value)).toEqual(["ext4"]);
		expect(within(dialog).getByTestId("fs-missing").textContent).toMatch(
			/exFAT and FAT32 are not available.*exfatprogs or dosfstools/,
		);
	});

	it("an older answer without the list offers ext4 only", async () => {
		const { dialog } = await openFormat([stick()], "none");
		const select = within(dialog).getByLabelText(
			"File system",
		) as HTMLSelectElement;
		expect([...select.options].map((o) => o.value)).toEqual(["ext4"]);
	});

	it("shows the helper's refusal in the dialog and keeps it open", async () => {
		api.disk.drive.format.mutate.mockRejectedValue(
			trpcError("A partition is mounted at /media/neo/TRAVEL", "CONFLICT"),
		);
		const { user, dialog } = await openFormat([stick()]);
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		await user.click(within(dialog).getByRole("button", { name: "Format" }));
		expect(await within(dialog).findByText("Not formatted")).toBeTruthy();
		expect(within(dialog).getByText(/A partition is mounted/)).toBeTruthy();
	});

	it("cancelling the sign-in leaves the dialog as it was, without an error", async () => {
		api.disk.drive.format.mutate.mockRejectedValue(confirmRequiredError());
		const { user, dialog } = await openFormat([stick()]);
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		await user.click(within(dialog).getByRole("button", { name: "Format" }));
		const confirm = await screen.findByRole("dialog", {
			name: /Confirm it's you/,
		});
		await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(
				screen.queryByRole("dialog", { name: /Confirm it's you/ }),
			).toBeNull(),
		);
		expect(within(dialog).queryByText("Not formatted")).toBeNull();
		expect(api.disk.drive.format.mutate).toHaveBeenCalledTimes(1);
	});

	it("is a sheet on the phone with no accessibility violations", async () => {
		const user = userEvent.setup();
		const root = await open([stick()], ["ext4", "exfat", "vfat"], "phone");
		await user.click(within(root).getByRole("button", { name: "Format sdc" }));
		const dialog = await screen.findByRole("dialog", { name: /Format sdc/ });
		expect((await axe(dialog)).violations).toEqual([]);
	});
});

describe("Partition", () => {
	const openPartition = async () => {
		const user = userEvent.setup();
		const root = await open([stick()]);
		await user.click(
			within(root).getByRole("button", { name: "Partition sdc" }),
		);
		const dialog = await screen.findByRole("dialog", { name: /Partition sdc/ });
		return { user, dialog };
	};

	it("two partitions: a size for the first, the rest for the second", async () => {
		const { user, dialog } = await openPartition();
		const partition = within(dialog).getByRole("button", { name: "Partition" });
		expect((partition as HTMLButtonElement).disabled).toBe(true);
		await user.type(
			within(dialog).getByLabelText("Size", { selector: "#part-size-0" }),
			"10",
		);
		await user.selectOptions(
			within(dialog).getByLabelText("File system", { selector: "#part-fs-0" }),
			"ext4",
		);
		await user.type(
			within(dialog).getByLabelText(/^Label/, { selector: "#part-label-0" }),
			"files",
		);
		await user.type(
			within(dialog).getByLabelText(/^Label/, { selector: "#part-label-1" }),
			"SHARE",
		);
		expect(within(dialog).getByText("The rest: 22 GB")).toBeTruthy();
		expect(within(dialog).getByTestId("part-summary").textContent).toBe(
			"ext4 10 GB · exFAT 22 GB",
		);
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		expect((partition as HTMLButtonElement).disabled).toBe(false);
		await user.click(partition);
		await waitFor(() =>
			expect(api.disk.drive.partition.mutate).toHaveBeenCalled(),
		);
		const sent = api.disk.drive.partition.mutate.mock.calls[0]?.[0] as {
			parts: { sizeBytes: number | "rest"; fs: string; label: string }[];
		};
		expect(sent).toMatchObject({
			driveId: "sandisk",
			expect: SEEN,
			table: "gpt",
			confirm: "erase sdc",
		});
		expect(sent.parts).toEqual([
			{ sizeBytes: bytesOfGb("10"), fs: "ext4", label: "files" },
			{ sizeBytes: "rest", fs: "exfat", label: "SHARE" },
		]);
		expect((sent.parts[0]?.sizeBytes as number) % 1_048_576).toBe(0);
		expect(
			await screen.findByText("Partitioned sdc into 2 partitions"),
		).toBeTruthy();
	});

	it("says when the sizes do not fit, and keeps Partition off", async () => {
		const { user, dialog } = await openPartition();
		await user.type(
			within(dialog).getByLabelText("Size", { selector: "#part-size-0" }),
			"40",
		);
		expect(within(dialog).getByText("The sizes do not fit")).toBeTruthy();
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Partition",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("adds up to four partitions and takes them away again", async () => {
		const { user, dialog } = await openPartition();
		const add = () =>
			within(dialog).queryByRole("button", { name: "Add a partition" });
		await user.click(add() as HTMLElement);
		await user.click(add() as HTMLElement);
		expect(
			within(
				within(dialog).getByRole("list", { name: "Partitions" }),
			).getAllByRole("listitem").length,
		).toBe(4);
		expect(add()).toBeNull();
		await user.click(
			within(dialog).getByRole("button", { name: "Remove partition 4" }),
		);
		expect(
			within(
				within(dialog).getByRole("list", { name: "Partitions" }),
			).getAllByRole("listitem").length,
		).toBe(3);
		expect(add()).toBeTruthy();
	});

	it("needs the sign-in confirmation like Format", async () => {
		api.disk.drive.partition.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ partitions: [] });
		const { user, dialog } = await openPartition();
		await user.type(
			within(dialog).getByLabelText("Size", { selector: "#part-size-0" }),
			"10",
		);
		await user.type(
			within(dialog).getByLabelText("Type erase sdc to confirm"),
			"erase sdc",
		);
		await user.click(within(dialog).getByRole("button", { name: "Partition" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.disk.drive.partition.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalled();
	});
});

describe("bytesOfGb", () => {
	it("rounds to whole MiB and refuses what is not a size", () => {
		expect(bytesOfGb("1")! % 1_048_576).toBe(0);
		expect(bytesOfGb("1,5")).toBe(bytesOfGb("1.5"));
		for (const text of ["", "0", "-1", "abc", "1e400"])
			expect(bytesOfGb(text), text).toBeNull();
	});
});
