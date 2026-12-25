import {
	type Drive,
	type DriveList,
	driveLayoutDigest,
	type SystemMoveInfo,
} from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { confirmRequiredError } from "@/test/errors";
import { createJobWatch } from "@/test/job-watch";
import { renderNative } from "@/test/render-native";

// Disk > Drives after a system move: the old system disk and the new one on their cards, and the erase dialog of the old one.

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
		systemMove: {
			plan: { query: vi.fn() },
			erase: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const GB = 1e9;
const FEATURES = ["home", "settings", "settings.storage", "machines"] as const;

const NEW: Drive = {
	id: "wwn-new",
	path: "/dev/nvme0n1",
	model: "Samsung SSD 990",
	vendor: null,
	serial: "NEOMOVE000002",
	bus: "nvme",
	sizeBytes: 1000 * GB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "bbbb-2",
	partitions: [],
	use: ["system"],
	changeable: false,
	lockedReason: "Holds the system",
};
const OLD: Drive = {
	id: "old-ssd",
	path: "/dev/sdd",
	model: "Mock M.2 SSD",
	vendor: "ATA",
	serial: "NEOSSD000001",
	bus: "sata",
	sizeBytes: 512 * GB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "aaaa-1",
	partitions: [],
	use: ["old-system"],
	changeable: false,
	lockedReason: "The old system disk: the way back until 2026-12-14",
};
const TARGET: Drive = {
	...NEW,
	id: "wwn-target",
	path: "/dev/nvme1n1",
	model: "Samsung SSD 990 PRO",
	use: ["move-target"],
	lockedReason: "Being prepared as the new system disk",
};

const move = (over: Partial<SystemMoveInfo> = {}): SystemMoveInfo => ({
	role: "target",
	state: "kept",
	mode: "encrypted",
	keepUntil: Date.UTC(2026, 11, 14),
	oldDriveId: "old-ssd",
	newDriveId: "wwn-new",
	canErase: true,
	broken: false,
	method: null,
	...over,
});

const watch = createJobWatch();
const SEEN = driveLayoutDigest(OLD);
const PLAN = {
	methods: ["nvme-format-user", "blkdiscard-secure", "zero-fill"],
	note: "",
};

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
	api.disk.systemMove.plan.query.mockResolvedValue(PLAN);
	api.disk.systemMove.erase.mutate.mockResolvedValue({ jobId: "job1" });
});

const open = async (
	drives: Drive[],
	systemMove: SystemMoveInfo | undefined,
	device: "desktop" | "phone" = "desktop",
) => {
	const answer: DriveList = {
		drives,
		at: 1,
		...(systemMove ? { systemMove } : {}),
	};
	api.disk.drives.query.mockResolvedValue(answer);
	renderNative("/disk/drives", { device, features: FEATURES });
	const root =
		device === "desktop"
			? await screen.findByRole("region", { name: /^Disk/ })
			: await screen.findByTestId("phone-shell");
	await within(root).findAllByText(/Samsung SSD 990/, {
		selector: ".card-title",
	});
	return root;
};
const cardOf = (root: HTMLElement, title: RegExp) =>
	within(root)
		.getByText(title, { selector: ".card-title" })
		.closest(".card") as HTMLElement;

describe("the cards", () => {
	it("the old system disk: badge, the reason with the date, no Format, and the erase button when it can go", async () => {
		const root = await open([NEW, OLD], move());
		const card = cardOf(root, /Mock M.2 SSD/);
		expect(within(card).getByText("Old system disk")).toBeTruthy();
		expect(
			within(card).getByText(
				/The old system disk: the way back until 2026-12-14/,
			),
		).toBeTruthy();
		expect(within(card).queryByRole("button", { name: /^Format/ })).toBeNull();
		expect(
			within(card).getByRole("button", {
				name: "Erase the old system disk sdd",
			}),
		).toBeTruthy();
		// the system disk beside it has none
		expect(
			within(cardOf(root, /^Samsung SSD 990$/)).queryAllByRole("button"),
		).toEqual([]);
	});

	it("after a stopped erase the disk has no table: it is still the old system disk, the button is there and names an empty table id (N1)", async () => {
		const blank: Drive = { ...OLD, table: null, tableId: null, partitions: [] };
		const root = await open([NEW, blank], move());
		const card = cardOf(root, /Mock M.2 SSD/);
		expect(within(card).getByText("Old system disk")).toBeTruthy();
		expect(within(card).queryByRole("button", { name: /^Format/ })).toBeNull();
		const user = userEvent.setup();
		await user.click(
			within(card).getByRole("button", {
				name: "Erase the old system disk sdd",
			}),
		);
		const dialog = await screen.findByRole("dialog", {
			name: /Erase the old system disk/,
		});
		await within(dialog).findByRole("list", {
			name: "Methods that will be tried",
		});
		expect(api.disk.systemMove.plan.query).toHaveBeenCalledWith({
			driveId: "old-ssd",
			serial: "NEOSSD000001",
			tableId: "",
		});
	});

	it("no erase button while the way back lasts, or when the record names another disk", async () => {
		const root = await open([NEW, OLD], move({ canErase: false }));
		expect(
			within(cardOf(root, /Mock M.2 SSD/)).queryByRole("button", {
				name: /Erase/,
			}),
		).toBeNull();
	});

	it("no erase button on a disk that is not the old one", async () => {
		const root = await open([NEW, OLD], move({ oldDriveId: "something-else" }));
		expect(screen.queryByRole("button", { name: /Erase the old/ })).toBeNull();
		expect(within(root).getByText("Old system disk")).toBeTruthy();
	});

	it("the new system disk of a move in progress: badge, reason, no button at all", async () => {
		const root = await open(
			[NEW, TARGET],
			move({
				role: "source",
				state: "copied",
				canErase: false,
				oldDriveId: "wwn-new",
				newDriveId: "wwn-target",
			}),
		);
		const card = cardOf(root, /^Samsung SSD 990 PRO$/);
		expect(
			within(card).getByText("New system disk (move in progress)"),
		).toBeTruthy();
		expect(
			within(card).getByText("Being prepared as the new system disk"),
		).toBeTruthy();
		expect(within(card).queryAllByRole("button")).toEqual([]);
	});

	it("a disk that holds a newer copy after the way back says so", async () => {
		const root = await open(
			[NEW, TARGET],
			move({ role: "source", state: "way-back", canErase: false }),
		);
		expect(
			within(cardOf(root, /^Samsung SSD 990 PRO$/)).getByText(
				"Newer system disk",
			),
		).toBeTruthy();
	});

	it("the system disk under an in-place encryption is badged", async () => {
		const root = await open(
			[
				{
					...NEW,
					use: ["system", "encrypting"],
					lockedReason: "Being encrypted: 42 %",
				},
			],
			undefined,
		);
		const card = cardOf(root, /^Samsung SSD 990$/);
		expect(within(card).getByText("Being encrypted")).toBeTruthy();
		expect(within(card).getByText("Being encrypted: 42 %")).toBeTruthy();
	});
});

describe.each(["desktop", "phone"] as const)(
	"the erase dialog (%s)",
	(device) => {
		const openDialog = async () => {
			const root = await open([NEW, OLD], move(), device);
			const user = userEvent.setup();
			await user.click(
				within(cardOf(root, /Mock M.2 SSD/)).getByRole("button", {
					name: "Erase the old system disk sdd",
				}),
			);
			const dialog = await screen.findByRole("dialog", {
				name: /Erase the old system disk/,
			});
			return { user, dialog };
		};

		it("says what goes and which methods are tried, in order; the button needs the typed name", async () => {
			const { user, dialog } = await openDialog();
			expect(within(dialog).getAllByText(/Mock M\.2 SSD/).length).toBeTruthy();
			expect(within(dialog).getByText(/serial NEOSSD000001/)).toBeTruthy();
			expect(within(dialog).getByText(/the way back ends/i)).toBeTruthy();
			const list = await within(dialog).findByRole("list", {
				name: "Methods that will be tried",
			});
			expect(
				within(list)
					.getAllByRole("listitem")
					.map((li) => li.textContent),
			).toEqual([
				"NVMe format with user-data erase",
				"Secure discard of every block",
				"Zeros only: remapped blocks may keep old data",
			]);
			expect(api.disk.systemMove.plan.query).toHaveBeenCalledWith({
				driveId: "old-ssd",
				serial: "NEOSSD000001",
				tableId: "aaaa-1",
			});
			const erase = within(dialog).getByRole("button", {
				name: "Erase the disk",
			});
			expect((erase as HTMLButtonElement).disabled).toBe(true);
			await user.type(
				within(dialog).getByLabelText("Type sdd to confirm"),
				"sdc",
			);
			expect((erase as HTMLButtonElement).disabled).toBe(true);
			await user.clear(within(dialog).getByLabelText("Type sdd to confirm"));
			await user.type(
				within(dialog).getByLabelText("Type sdd to confirm"),
				"sdd",
			);
			expect((erase as HTMLButtonElement).disabled).toBe(false);
		});

		it("says what a cut leaves of a drive's own format and how to get out, only where a format is on the list", async () => {
			const { dialog } = await openDialog();
			const text = await within(dialog).findByText(
				/has not tried the drive's own format on a real drive/,
			);
			expect(text.textContent).toMatch(
				/refuse reading and writing until a format has finished: run the erase again/,
			);
			expect(text.textContent).toContain(
				"sudo nvme format /dev/NAME --ses=1 on the host, without --force.",
			);
			cleanup();
			api.disk.systemMove.plan.query.mockResolvedValue({
				...PLAN,
				methods: ["blkdiscard-secure", "zero-fill"],
			});
			const plain = await openDialog();
			await within(plain.dialog).findByRole("list", {
				name: "Methods that will be tried",
			});
			expect(
				within(plain.dialog).queryByText(/has not tried the drive's own/),
			).toBeNull();
		});

		it("sends the names, the digest and the typed name after the sign-in, then follows the job to the method that worked", async () => {
			api.disk.systemMove.erase.mutate
				.mockRejectedValueOnce(confirmRequiredError())
				.mockResolvedValueOnce({ jobId: "job1" });
			const { user, dialog } = await openDialog();
			await within(dialog).findByRole("list", {
				name: "Methods that will be tried",
			});
			await user.type(
				within(dialog).getByLabelText("Type sdd to confirm"),
				"sdd",
			);
			await user.click(
				within(dialog).getByRole("button", { name: "Erase the disk" }),
			);
			await user.type(await screen.findByLabelText("Password"), "pw");
			await user.click(screen.getByRole("button", { name: "Confirm" }));
			await waitFor(() =>
				expect(api.disk.systemMove.erase.mutate).toHaveBeenCalledTimes(2),
			);
			expect(api.disk.systemMove.erase.mutate).toHaveBeenLastCalledWith({
				driveId: "old-ssd",
				serial: "NEOSSD000001",
				tableId: "aaaa-1",
				expect: SEEN,
				confirm: "sdd",
			});
			await waitFor(() => expect(watch.ids()).toEqual(["job1"]));
			watch.emit("job1", {
				kind: "system-move.erase",
				state: "running",
				progress: 42,
				message: "Erasing: 210 GB of 512 GB",
			});
			expect(await screen.findByText("Erasing: 210 GB of 512 GB")).toBeTruthy();
			const bar = screen.getByRole("progressbar", { name: "Erasing" });
			expect(bar).toBeTruthy();
			watch.emit("job1", {
				kind: "system-move.erase",
				state: "succeeded",
				progress: 100,
				message: "Erased with NVMe format with user-data erase",
				result: { ok: true, method: "nvme-format-user", note: "x" },
			});
			expect(
				await screen.findByText("The old system disk is erased"),
			).toBeTruthy();
			expect(
				screen.getByText(
					/Erased with NVMe format with user-data erase\. You can now format it\./,
				),
			).toBeTruthy();
			await user.click(
				screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement,
			);
			await waitFor(() =>
				expect(
					screen.queryByRole("dialog", { name: /Erase the old system disk/ }),
				).toBeNull(),
			);
		});

		it("a failed job says so and keeps nothing recorded", async () => {
			const { user, dialog } = await openDialog();
			await within(dialog).findByRole("list", {
				name: "Methods that will be tried",
			});
			await user.type(
				within(dialog).getByLabelText("Type sdd to confirm"),
				"sdd",
			);
			await user.click(
				within(dialog).getByRole("button", { name: "Erase the disk" }),
			);
			await waitFor(() => expect(watch.ids()).toEqual(["job1"]));
			watch.emit("job1", {
				kind: "system-move.erase",
				state: "failed",
				progress: 10,
				message: "The old system disk could not be erased by any method",
			});
			expect(
				await screen.findByText("The old system disk was not erased"),
			).toBeTruthy();
			expect(screen.getByText(/Nothing was recorded/)).toBeTruthy();
		});

		it("a refusal of the server shows its sentence and the dialog stays", async () => {
			api.disk.systemMove.erase.mutate.mockRejectedValue(
				new Error("The old system disk is the way back until 2026-12-28"),
			);
			const { user, dialog } = await openDialog();
			await within(dialog).findByRole("list", {
				name: "Methods that will be tried",
			});
			await user.type(
				within(dialog).getByLabelText("Type sdd to confirm"),
				"sdd",
			);
			await user.click(
				within(dialog).getByRole("button", { name: "Erase the disk" }),
			);
			expect(
				await within(dialog).findByText(/the way back until 2026-12-28/),
			).toBeTruthy();
			expect(watch.ids()).toEqual([]);
		});

		it("a disk the helper will not erase now shows why and cannot be erased", async () => {
			api.disk.systemMove.plan.query.mockRejectedValue(
				new Error("This host does not run from the new system disk"),
			);
			const { user, dialog } = await openDialog();
			expect(
				await within(dialog).findByText(
					/does not run from the new system disk/,
				),
			).toBeTruthy();
			await user.type(
				within(dialog).getByLabelText("Type sdd to confirm"),
				"sdd",
			);
			expect(
				(
					within(dialog).getByRole("button", {
						name: "Erase the disk",
					}) as HTMLButtonElement
				).disabled,
			).toBe(true);
		});
	},
);
