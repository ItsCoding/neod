import {
	DATA_SLOTS,
	type DataDiskList,
	type DataDiskPeekResult,
	type DataDiskUser,
	type DataDiskView,
	type Drive,
	type DrivePartition,
} from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { createJobWatch } from "@/test/job-watch";
import { renderNative } from "@/test/render-native";

// Disk > Drives, the data disks: a card for every state, the set up, the recovery key that only the terminal shows, and what
// can be done with a disk.

const api = vi.hoisted(() => ({
	jobs: { watch: { subscribe: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	machines: { storage: { get: { query: vi.fn() } } },
	storage: { mounts: { list: { query: vi.fn() } } },
	disk: {
		filesystems: { query: vi.fn() },
		drives: { query: vi.fn() },
		scan: { status: { query: vi.fn() } },
		data: {
			list: { query: vi.fn() },
			uses: { query: vi.fn() },
			peek: { mutate: vi.fn() },
			attach: { mutate: vi.fn() },
			rename: { mutate: vi.fn() },
			retry: { mutate: vi.fn() },
			stop: { mutate: vi.fn() },
			eject: { mutate: vi.fn() },
			adopt: { mutate: vi.fn() },
			clear: { mutate: vi.fn() },
			recoveryKey: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const GB = 1e9;
const ID = "a".repeat(32);
const FEATURES = ["home", "settings", "settings.storage", "machines"] as const;
/** Words of the system that the owner is not to need. */
const JARGON = /LUKS|\bmount|\bslot\b|\bheader\b|systemd|\buuid\b/i;

const part = (over: Partial<DrivePartition> = {}): DrivePartition => ({
	path: "/dev/sdb1",
	number: 1,
	start: 1_048_576,
	sizeBytes: 3990 * GB,
	fsType: "ext4",
	label: "old",
	uuid: null,
	mountpoints: [],
	usedBytes: null,
	use: [],
	...over,
});
const drive = (over: Partial<Drive> = {}): Drive => ({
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
	partitions: [part()],
	use: [],
	changeable: true,
	lockedReason: null,
	...over,
});
const disk = (over: Partial<DataDiskView> = {}): DataDiskView => ({
	slot: "disk1",
	diskId: ID,
	name: "Photos",
	path: "/srv/disks/disk1",
	state: "ready",
	fsType: "ext4",
	encrypted: false,
	locked: false,
	headerCopies: null,
	recoveryKey: null,
	jobId: null,
	connecting: false,
	removable: false,
	comesBack: true,
	driveId: "st4000",
	totalBytes: 4000 * GB,
	freeBytes: 2600 * GB,
	lastMountedAt: 1_700_000_000_000,
	...over,
});
const look = (over: Partial<DataDiskPeekResult> = {}): DataDiskPeekResult => ({
	blank: false,
	partitions: ["/dev/sdb1"],
	partition: "/dev/sdb1",
	fsType: "ext4",
	label: "old-backups",
	uuid: "u1",
	sizeBytes: 4000 * GB,
	usedBytes: 1200 * GB,
	entries: ["documents", "photos"],
	more: 4,
	empty: false,
	marker: null,
	neod: null,
	cannotKeep: null,
	encrypts: false,
	...over,
});

const watch = createJobWatch();
const drives = (...list: Drive[]) =>
	api.disk.drives.query.mockResolvedValue({ drives: list, at: 1 });
const disks = (...list: DataDiskView[]) =>
	api.disk.data.list.query.mockResolvedValue({
		disks: list,
		leftovers: [],
		unreadable: [],
	} satisfies DataDiskList);
const users = (...list: DataDiskUser[]) =>
	api.disk.data.uses.query.mockResolvedValue([{ slot: "disk1", users: list }]);

beforeEach(() => {
	vi.resetAllMocks();
	watch.reset();
	localStorage.clear();
	api.jobs.watch.subscribe.mockImplementation(watch.subscribe);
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
	for (const call of [
		"rename",
		"retry",
		"stop",
		"adopt",
		"clear",
		"recoveryKey",
	] as const)
		api.disk.data[call].mutate.mockResolvedValue({ ok: true });
	api.disk.data.eject.mutate.mockResolvedValue({ poweredOff: true });
	api.disk.data.attach.mutate.mockResolvedValue({ jobId: "j1", slot: "disk1" });
	api.disk.data.uses.query.mockResolvedValue([]);
	drives(drive());
	disks();
});

const open = async (device: "desktop" | "phone" = "desktop") => {
	renderNative("/disk/drives", { device, features: FEATURES });
	return device === "desktop"
		? await screen.findByRole("region", { name: /^Disk/ })
		: await screen.findByTestId("phone-shell");
};
const card = async (title = "Photos") =>
	(await screen.findByText(title, { selector: ".card-title" })).closest(
		".card",
	) as HTMLElement;

describe("the card", () => {
	it.each([
		["ready", {}, "Connected", ["Open in Files", "Rename", "Stop using…"]],
		["missing", { driveId: null }, "Missing", ["Look again", "Rename"]],
		["failed", {}, "Not connected", ["Look again", "Rename", "Stop using…"]],
		[
			"failed",
			{ locked: true, encrypted: true },
			"Locked",
			["Look again", "Stop using…"],
		],
		["read-only", {}, "Read only", ["Open in Files", "Look again"]],
		["wrong", { driveId: null }, "Wrong disk", ["Look again"]],
		["errors", {}, "Errors", ["Rename", "Stop using…"]],
		["stopped", { comesBack: false }, "Stopped", ["Use again", "Rename"]],
		[
			"stopped",
			{ driveId: null, comesBack: false },
			"Not plugged in",
			["Use again"],
		],
		["failed", { connecting: true }, "Being checked", []],
		["not-finished", {}, "Not finished", ["Set up again…", "Take it off"]],
		["not-set-up", { driveId: null }, "Not set up here", ["Rename"]],
	] as const)(
		"%s %j: says so in plain words, with what can be done",
		async (state, over, chip, actions) => {
			disks(disk({ state, ...over }));
			await open();
			const it = await card();
			expect(within(it).getByText(chip)).toBeTruthy();
			for (const name of actions)
				expect(
					within(it).queryByRole("button", { name }) ??
						within(it).queryByRole("link", { name }),
					name,
				).toBeTruthy();
			expect(it.textContent).not.toMatch(JARGON);
			// forgetting a disk is a command on the server, never a button
			expect(within(it).queryByRole("button", { name: /forget/i })).toBeNull();
			const wayOut = within(it).queryByLabelText(
				"the command that takes it off",
			);
			expect(wayOut?.textContent ?? null).toBe(
				["Missing", "Not connected", "Locked", "Errors"].includes(chip)
					? "sudo neo disks forget disk1"
					: null,
			);
		},
	);

	it("a disk with errors is not called another disk, names what works, and promises nothing about the files", async () => {
		disks(disk({ state: "errors" }));
		await open();
		const it = await card();
		expect(it.textContent).toContain(
			"The disk had errors, and neod cannot read it now.",
		);
		// only the mark of the disk may be damaged: the terminal can read what neod does not
		expect(it.textContent).toContain(
			"copy what can still be read off it in the terminal of the server: its files are at /srv/disks/disk1",
		);
		expect(it.textContent).toContain("Restart the server");
		expect(it.textContent).toContain("Stop using, then Use again");
		expect(it.textContent).toContain("look at Health details");
		expect(it.textContent).not.toMatch(/another disk|nothing to it/i);
		// it would find the disk connected and change nothing
		expect(within(it).queryByRole("button", { name: "Look again" })).toBeNull();
		expect(
			within(it).queryByRole("link", { name: "Open in Files" }),
		).toBeNull();
		await userEvent.click(
			within(it).getByRole("button", { name: "Stop using…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).not.toContain("Every file stays on the disk");
	});

	it("a disk with errors that something uses: says that a restart needs none of it stopped, and what else would work", async () => {
		disks(disk({ state: "errors" }));
		users({ kind: "app", name: "stack immich", now: true });
		await open();
		await userEvent.click(
			within(await card()).getByRole("button", { name: "Stop using…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Photos is still in use",
		});
		const text = () => dialog.textContent;
		await waitFor(() => expect(text()).toContain("immich"));
		expect(text()).toContain(
			"Restart the server instead: that connects the disk anew, and nothing of this has to be stopped for it.",
		);
		// "Stop" is not offered for an app that only waits, "Take down" is
		expect(text()).toContain("Take down");
		// nothing can be moved off a disk that cannot be read
		expect(text()).not.toMatch(/move/i);
	});

	it.each([
		["docker", "Docker's images"],
		["drop", "Drop"],
	] as const)(
		"%s on a disk with errors: only a restart is named",
		async (kind, name) => {
			disks(disk({ state: "errors" }));
			users({ kind, name, now: true });
			await open();
			await userEvent.click(
				within(await card()).getByRole("button", { name: "Stop using…" }),
			);
			const dialog = await screen.findByRole("dialog", {
				name: "Photos is still in use",
			});
			expect(dialog.textContent).toContain("Restart the server instead");
			expect(dialog.textContent).not.toContain("Take down");
		},
	);

	it("a disk that is not connected can be put aside; the question says only what is true then", async () => {
		disks(disk({ state: "failed" }));
		await open();
		const it = await card();
		await userEvent.click(
			within(it).getByRole("button", { name: "Stop using…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Stop using Photos?",
		});
		expect(dialog.textContent).toContain(
			"neod does not try to connect the disk any more, until you press Use again. Nothing on it is changed.",
		);
		expect(dialog.textContent).not.toMatch(/disconnects|Every file/);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Stop using it" }),
		);
		expect(api.disk.data.stop.mutate).toHaveBeenCalledWith({ slot: "disk1" });
	});

	it("not while it is being connected", async () => {
		disks(disk({ state: "failed", connecting: true }));
		await open();
		expect(
			within(await card()).queryByRole("button", { name: "Stop using…" }),
		).toBeNull();
	});

	it.each([
		[
			"app",
			"stack immich",
			"for the disk. Start it yourself once the disk is in use again.",
		],
		["docker", "Docker's images", "press Use the system disk again"],
		[
			"drop",
			"Drop",
			"while it has items on the disk, the disk cannot be put aside. Connect it again, or take it off the list with the command on its card",
		],
	] as const)(
		"not connected and needed by %s: says what lets go of it",
		async (kind, name, says) => {
			disks(disk({ state: "failed" }));
			users({ kind, name, now: true });
			await open();
			await userEvent.click(
				within(await card()).getByRole("button", { name: "Stop using…" }),
			);
			const dialog = await screen.findByRole("dialog", {
				name: "Photos is still in use",
			});
			await waitFor(() => expect(dialog.textContent).toContain(says));
			expect(dialog.textContent).not.toMatch(/move them|Restart the server/);
		},
	);

	it("not connected and needed by an app, Docker and Drop: names the way for each", async () => {
		disks(disk({ state: "failed" }));
		users(
			{ kind: "app", name: "stack immich", now: true },
			{ kind: "docker", name: "Docker's images", now: true },
			{ kind: "drop", name: "Drop", now: true },
		);
		await open();
		await userEvent.click(
			within(await card()).getByRole("button", { name: "Stop using…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Photos is still in use",
		});
		for (const way of [
			"Take down",
			"Use the system disk again",
			"Connect it again",
		])
			expect(dialog.textContent).toContain(way);
	});

	it("a stopped disk: nothing is said about its files, which nobody has looked at since", async () => {
		disks(disk({ state: "stopped", comesBack: false }));
		await open();
		const text = (await card()).textContent;
		expect(text).toContain("You took it out of use.");
		expect(text).not.toMatch(/file is still|files are/i);
	});

	it("a state this page does not know breaks nothing", async () => {
		disks(
			disk({ state: "from-the-future" as DataDiskView["state"] }),
			disk({ slot: "disk2", name: "Films" }),
		);
		await open();
		const it = await card();
		expect(it.textContent).toContain("Reload this page");
		expect(within(await card("Films")).getByText("Connected")).toBeTruthy();
	});

	it("an ejected disk connects by itself when it is plugged in; a stopped one waits for Use again", async () => {
		disks(
			disk({ state: "stopped", driveId: null, removable: true }),
			disk({
				slot: "disk2",
				name: "Films",
				state: "stopped",
				driveId: null,
				removable: true,
				comesBack: false,
			}),
		);
		await open();
		const ejected = await card();
		expect(ejected.textContent).toContain(
			"Plug it in: neod connects it by itself.",
		);
		expect(
			within(ejected).queryByRole("button", { name: "Use again" }),
		).toBeNull();
		expect((await card("Films")).textContent).toContain(
			"Plug it in, then press Use again.",
		);
	});

	it("a list that cannot be read is said", async () => {
		api.disk.data.list.query.mockRejectedValue(
			trpcError("The helper does not answer", "INTERNAL_SERVER_ERROR"),
		);
		await open();
		expect(
			await screen.findByText("Could not read the data disks"),
		).toBeTruthy();
	});

	it("a command says that it is copied only when it is", async () => {
		disks(disk({ state: "not-set-up", driveId: null }));
		const user = userEvent.setup();
		await open();
		const copy = within(await card()).getByRole("button", {
			name: "Copy the command",
		});
		const write = vi
			.spyOn(navigator.clipboard, "writeText")
			.mockRejectedValueOnce(new Error("no"));
		await user.click(copy);
		await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
		expect(copy.className).not.toContain("is-done");
		await user.click(copy);
		await waitFor(() => expect(copy.className).toContain("is-done"));
	});

	it("a disk has one card: its drive is not listed again below", async () => {
		disks(disk());
		await open();
		await card();
		await waitFor(() =>
			expect(
				screen.queryByText(/ST4000VN006/, { selector: ".card-title" }),
			).toBeNull(),
		);
	});

	it("a missing disk says what waits for it, with the way to each", async () => {
		disks(disk({ state: "missing", driveId: null }));
		users(
			{ kind: "app", name: "stack immich", now: false },
			{ kind: "machine", name: "web", now: false },
			{ kind: "drop", name: "Drop", now: true },
		);
		await open();
		const it = await card();
		expect(
			await within(it).findByText(
				/immich is stopped until it is back. web does not start without it. Drop is off. Nothing is written anywhere else/,
			),
		).toBeTruthy();
		const href = (name: string) =>
			within(it).getByRole("link", { name }).getAttribute("href");
		expect(href("immich")).toBe("/docker/immich");
		expect(href("web")).toBe("/machines/web");
		expect(href("Drop")).toBe("/drop/settings");
		await userEvent.click(
			within(it).getByRole("button", { name: "Look again" }),
		);
		expect(api.disk.data.retry.mutate).toHaveBeenCalledWith({ slot: "disk1" });
	});

	it("shows how far a set up is after its window was closed", async () => {
		disks(disk({ state: "preparing", jobId: "j9" }));
		await open();
		await waitFor(() => expect(watch.ids()).toContain("j9"));
		watch.emit("j9", {
			steps: [
				{ label: "Checking the disk again", state: "done" },
				{ label: "Erasing the disk", state: "running" },
			],
		});
		const it = await card();
		expect(await within(it).findByText("Erasing the disk")).toBeTruthy();
		expect(within(it).getByText("step 2 of 2")).toBeTruthy();
	});

	it("a place neod has no record of can be taken back or off; one it cannot read says what to remove", async () => {
		api.disk.data.list.query.mockResolvedValue({
			disks: [],
			leftovers: [
				{ slot: "disk2", takeBack: true },
				{ slot: "disk3", takeBack: false },
			],
			unreadable: ["disk4"],
		});
		await open();
		const cards = await waitFor(() => {
			const all = screen.getAllByText("A disk neod has no record of");
			expect(all).toHaveLength(3);
			return all.map((t) => t.closest(".card") as HTMLElement);
		});
		const [own, other, broken] = cards as [
			HTMLElement,
			HTMLElement,
			HTMLElement,
		];
		await userEvent.click(
			within(own).getByRole("button", { name: "Take it back" }),
		);
		expect(api.disk.data.adopt.mutate).toHaveBeenCalledWith({ slot: "disk2" });
		expect(
			within(other).queryByRole("button", { name: "Take it back" }),
		).toBeNull();
		await userEvent.click(
			within(other).getByRole("button", { name: "Take it off" }),
		);
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Take it off",
			}),
		);
		expect(api.disk.data.clear.mutate).toHaveBeenCalledWith({ slot: "disk3" });
		expect(within(broken).getByText(/srv-disks-disk4\.mount/)).toBeTruthy();
		expect(within(broken).queryAllByRole("button")).toEqual([]);
	});

	it.each(["desktop", "phone"] as const)(
		"has no accessibility problem (%s)",
		async (device) => {
			disks(
				disk({
					encrypted: true,
					recoveryKey: { confirmedAt: null },
					headerCopies: { here: true, share: false },
				}),
			);
			users({ kind: "docker", name: "Docker's images", now: true });
			const root = await open(device);
			await card();
			await screen.findByRole("button", { name: "Docker's images" });
			const { violations } = await axe(root);
			expect(violations.map((v) => v.id)).toEqual([]);
		},
	);
});

describe("the recovery key", () => {
	const encrypted = (confirmedAt: number | null) =>
		disk({
			encrypted: true,
			recoveryKey: { confirmedAt },
			headerCopies: { here: true, share: true },
		});

	it("is asked for until the owner says it is written down; the page only has the command", async () => {
		disks(encrypted(null));
		await open();
		const it = within(await card()).getByTestId("recovery-key");
		expect(within(it).getByLabelText("the command").textContent).toBe(
			"sudo neo disks recovery-key disk1",
		);
		expect(it.textContent).toMatch(/cannot be guessed/);
		disks(encrypted(Date.now()));
		await userEvent.click(
			within(it).getByRole("button", { name: "I wrote it down" }),
		);
		expect(api.disk.data.recoveryKey.mutate).toHaveBeenCalledWith({
			slot: "disk1",
			diskId: ID,
			written: true,
		});
		await waitFor(() =>
			expect(screen.queryByTestId("recovery-key")).toBeNull(),
		);
	});

	it("the word can be taken back", async () => {
		disks(encrypted(Date.now()));
		await open();
		await userEvent.click(
			within(await card()).getByRole("button", {
				name: "I do not have it any more",
			}),
		);
		expect(api.disk.data.recoveryKey.mutate).toHaveBeenCalledWith({
			slot: "disk1",
			diskId: ID,
			written: false,
		});
	});

	it("a missing safety copy comes with the command that makes it", async () => {
		disks(
			disk({
				encrypted: true,
				recoveryKey: { confirmedAt: 1 },
				headerCopies: { here: true, share: false },
			}),
		);
		await open();
		const copies = await screen.findByRole("region", {
			name: "Safety copies for Photos",
		});
		expect(copies.textContent).toContain("On this server: there");
		expect(copies.textContent).toContain("On the backup share: missing");
		expect(
			within(copies).getByLabelText("the command for the copy").textContent,
		).toBe("sudo neo disks header-backup disk1");
	});
});

describe("stop, eject and rename", () => {
	it("a disk in use names what uses it, with links, and is not stopped", async () => {
		disks(disk());
		users(
			{ kind: "machine", name: "web", now: true },
			{ kind: "app", name: "stack immich", now: false },
		);
		await open();
		const it = await card();
		await within(it).findByRole("link", { name: "web" });
		await userEvent.click(
			within(it).getByRole("button", { name: "Stop using…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Photos is still in use",
		});
		expect(
			within(dialog).getByRole("link", { name: "web" }).getAttribute("href"),
		).toBe("/machines/web");
		expect(within(dialog).queryByText("immich")).toBeNull();
		expect(
			within(dialog).queryByRole("button", { name: "Stop using it" }),
		).toBeNull();
		expect(api.disk.data.stop.mutate).not.toHaveBeenCalled();
	});

	it("a free disk is stopped after one question; what is off and needs it is named", async () => {
		disks(disk());
		users({ kind: "app", name: "stack immich", now: false });
		await open();
		const it = await card();
		await within(it).findByRole("link", { name: "immich" });
		await userEvent.click(
			within(it).getByRole("button", { name: "Stop using…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toMatch(/Every file stays on the disk/);
		expect(within(dialog).getByText("immich")).toBeTruthy();
		api.disk.data.stop.mutate.mockRejectedValueOnce(
			trpcError("Photos is in use by web. Stop that first.", "CONFLICT"),
		);
		const stop = within(dialog).getByRole("button", { name: "Stop using it" });
		await userEvent.click(stop);
		expect(await within(dialog).findByText(/in use by web/)).toBeTruthy();
		await userEvent.click(stop);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("a removable disk can be ejected", async () => {
		drives(drive({ removable: true, bus: "usb" }));
		disks(disk({ removable: true }));
		await open();
		await userEvent.click(
			within(await card()).getByRole("button", { name: "Eject" }),
		);
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Eject",
			}),
		);
		expect(api.disk.data.eject.mutate).toHaveBeenCalledWith({
			slot: "disk1",
			driveId: "st4000",
			expect: expect.any(String),
		});
		expect(await screen.findByText(/You can unplug it now/)).toBeTruthy();
	});

	it("the name can be changed, and says when another disk has it", async () => {
		disks(disk());
		await open();
		await userEvent.click(
			within(await card()).getByRole("button", { name: "Rename" }),
		);
		const field = await screen.findByLabelText("Name");
		await userEvent.clear(field);
		api.disk.data.rename.mutate.mockRejectedValueOnce(
			trpcError("Another disk has that name", "CONFLICT"),
		);
		await userEvent.type(field, "Films{Enter}");
		expect(await screen.findByText("Another disk has that name")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.disk.data.rename.mutate).toHaveBeenLastCalledWith({
			slot: "disk1",
			name: "Films",
		});
	});
});

describe("setting up a disk", () => {
	const start = async () => {
		await open();
		await userEvent.click(
			await screen.findByRole("button", { name: "Set up sdb as data disk" }),
		);
		return screen.findByRole("dialog");
	};
	const button = (name: string) => screen.getByRole("button", { name });
	const next = () => userEvent.click(button("Next"));

	it("keeps the files: shows them, asks for a name, erases nothing and asks no password", async () => {
		api.disk.data.peek.mutate.mockResolvedValue(look());
		const dialog = await start();
		expect(
			await within(dialog).findByText("This disk holds files"),
		).toBeTruthy();
		expect(dialog.textContent).toContain("documents, photos and 4 more");
		expect(api.disk.data.peek.mutate).toHaveBeenCalledTimes(1);
		await next();
		expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe(
			"old-backups",
		);
		await next();
		expect(dialog.textContent).toMatch(/Nothing is erased/);
		expect(dialog.textContent).toMatch(/not shut down cleanly/);
		expect(dialog.textContent).not.toMatch(JARGON);
		await userEvent.click(button("Use this disk"));
		expect(api.disk.data.attach.mutate).toHaveBeenCalledWith({
			mode: "keep",
			driveId: "st4000",
			expect: expect.any(String),
			name: "old-backups",
			partition: "/dev/sdb1",
			takeOver: false,
		});
		await waitFor(() => expect(watch.ids()).toContain("j1"));
		disks(disk({ name: "old-backups" }));
		watch.emit("j1", { state: "succeeded" });
		expect(
			await screen.findByRole("dialog", { name: "old-backups is ready" }),
		).toBeTruthy();
		// the drive's own card went; the window stays with the result
		expect(await screen.findByText(/2.6 TB are free/)).toBeTruthy();
		expect(
			screen.queryByText(/ST4000VN006/, { selector: ".card-title" }),
		).toBeNull();
	});

	it("erases only after the tick, the phrase and the password; the page says what is lost", async () => {
		api.disk.data.peek.mutate.mockResolvedValue(look({ encrypts: true }));
		const dialog = await start();
		await userEvent.click(await screen.findByRole("radio", { name: /^Erase/ }));
		await next();
		expect(screen.getByTestId("encryption-note").textContent).toMatch(
			/will be encrypted/,
		);
		await next();
		const lost = screen.getByRole("list", { name: "What is lost" });
		expect(
			within(lost)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual([
			"The whole disk: 4 TB",
			"sdb1 (old), 4 TB: ext4, 1.2 TB used in documents, photos and 4 more",
		]);
		const erase = button("Erase and use") as HTMLButtonElement;
		await userEvent.type(
			screen.getByLabelText("Type erase sdb to confirm"),
			"erase sdb",
		);
		expect(erase.disabled).toBe(true);
		await userEvent.click(screen.getByRole("checkbox"));
		expect(erase.disabled).toBe(false);
		expect(dialog.textContent).not.toMatch(JARGON);
		api.disk.data.attach.mutate.mockRejectedValueOnce(confirmRequiredError());
		await userEvent.click(erase);
		await userEvent.type(await screen.findByLabelText("Password"), "secret-pw");
		await userEvent.click(button("Confirm"));
		await waitFor(() =>
			expect(api.disk.data.attach.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.disk.data.attach.mutate).toHaveBeenLastCalledWith({
			mode: "erase",
			driveId: "st4000",
			expect: expect.any(String),
			name: "old-backups",
			confirm: "erase sdb",
		});
		// done: the recovery key is asked for right there
		await waitFor(() => expect(watch.ids()).toContain("j1"));
		disks(disk({ encrypted: true, recoveryKey: { confirmedAt: null } }));
		watch.emit("j1", { state: "succeeded" });
		const done = await screen.findByRole("dialog", { name: "Photos is ready" });
		expect(within(done).getByTestId("recovery-key")).toBeTruthy();
	});

	it.each([
		[
			"the second of two was looked at",
			[
				part({ sizeBytes: 3000 * GB }),
				part({
					path: "/dev/sdb2",
					number: 2,
					label: null,
					sizeBytes: 12 * GB,
				}),
			],
			look({
				partitions: ["/dev/sdb1", "/dev/sdb2"],
				partition: "/dev/sdb2",
				usedBytes: 5 * GB,
				entries: ["photos"],
				more: 0,
			}),
			"The whole disk is erased, for good: 4 TB, with all 2 parts: sdb1 (old) and sdb2.",
			[
				"The whole disk: 4 TB, all 2 parts",
				"sdb1 (old), 3 TB: ext4, not looked into; it is erased too",
				"sdb2, 12 GB: ext4, 5 GB used in photos",
			],
		],
		[
			"only one has files that neod knows",
			[
				part({ fsType: null, label: null, sizeBytes: 3000 * GB }),
				part({
					path: "/dev/sdb2",
					number: 2,
					label: "photos",
					sizeBytes: 12 * GB,
				}),
				part({
					path: "/dev/sdb3",
					number: 3,
					label: null,
					fsType: "crypto_LUKS",
					sizeBytes: 900 * GB,
				}),
			],
			look({
				partitions: ["/dev/sdb2"],
				partition: "/dev/sdb2",
				usedBytes: 0,
				entries: [],
				more: 0,
				empty: true,
			}),
			"The whole disk is erased, for good: 4 TB, with all 3 parts: sdb1, sdb2 (photos) and sdb3.",
			[
				"The whole disk: 4 TB, all 3 parts",
				"sdb1, 3 TB: cannot be read; it is erased too",
				"sdb2 (photos), 12 GB: ext4, 0 B used",
				"sdb3, 900 GB: encrypted, so neod cannot see what is in it; it is erased too",
			],
		],
		[
			"none was looked at",
			[part(), part({ path: "/dev/sdb2", number: 2, label: "b" })],
			look({
				partitions: ["/dev/sdb1", "/dev/sdb2"],
				partition: null,
				fsType: null,
				label: null,
				usedBytes: null,
				sizeBytes: null,
				entries: [],
				more: 0,
			}),
			"The whole disk is erased, for good: 4 TB, with all 2 parts: sdb1 (old) and sdb2 (b).",
			[
				"The whole disk: 4 TB, all 2 parts",
				"sdb1 (old), 4 TB: ext4, not looked into; it is erased too",
				"sdb2 (b), 4 TB: ext4, not looked into; it is erased too",
			],
		],
	])(
		"an erase names every part of the drive: %s",
		async (_what, partitions, found, choice, lines) => {
			drives(drive({ partitions }));
			api.disk.data.peek.mutate.mockResolvedValue(found);
			await start();
			const erase = await screen.findByRole("radio", { name: /^Erase/ });
			expect(screen.getByRole("dialog").textContent).toContain(choice);
			await userEvent.click(erase);
			await next();
			await next();
			expect(
				within(screen.getByRole("list", { name: "What is lost" }))
					.getAllByRole("listitem")
					.map((li) => li.textContent),
			).toEqual(lines);
			expect(screen.getByRole("dialog").textContent).not.toMatch(JARGON);
		},
	);

	it("says whether it was a data disk of neod, or only has files copied from one", async () => {
		const marker = { diskId: "a".repeat(32), slot: "disk1" as const };
		api.disk.data.peek.mutate.mockResolvedValue(
			look({ marker: { ...marker, fsUuid: "u1" } }),
		);
		await start();
		expect(
			await screen.findByText(/It was a data disk of neod before/),
		).toBeTruthy();
		cleanup();
		api.disk.data.peek.mutate.mockResolvedValue(
			look({ marker: { ...marker, fsUuid: "u2" } }),
		);
		await start();
		expect(
			await screen.findByText(/were copied from a data disk of neod/),
		).toBeTruthy();
		expect(screen.queryByText(/It was a data disk of neod before/)).toBeNull();
	});

	describe("a disk with neod's own things on it and no other files", () => {
		const marker = {
			diskId: "a".repeat(32),
			slot: "disk1" as const,
			fsUuid: "u1",
		};
		const only = (over: Partial<DataDiskPeekResult>) =>
			look({ entries: [], more: 0, empty: true, usedBytes: 9 * GB, ...over });

		it.each([
			["with its marker", marker],
			["without a marker", null],
		])("%s: says so, and the erase names it", async (_what, mark) => {
			drives(drive());
			api.disk.data.peek.mutate.mockResolvedValue(
				only({ marker: mark, neod: ["apps", "machines", "docker", "drop"] }),
			);
			await start();
			expect(
				await screen.findByText(
					"This was a data disk of neod, and its things are still on it",
				),
			).toBeTruthy();
			const things =
				"the data of apps, disks of machines, Docker's images and files of Drop";
			const text = () => screen.getByRole("dialog").textContent;
			expect(text()).toContain(`neod kept on it: ${things}.`);
			expect(text()).not.toMatch(/no files/i);
			expect(text()).toContain(`That takes ${things} too.`);
			await userEvent.click(screen.getByRole("radio", { name: /^Erase/ }));
			await next();
			await next();
			expect(
				within(screen.getByRole("list", { name: "What is lost" }))
					.getAllByRole("listitem")
					.map((li) => li.textContent),
			).toContain(`What neod kept on it: ${things}`);
			expect(text()).toContain("Type erase sdb to confirm");
			expect(text()).toContain("This drive is not empty");
			expect(text()).not.toMatch(JARGON);
		});

		it("beside files of the owner both are named", async () => {
			api.disk.data.peek.mutate.mockResolvedValue(
				look({ marker, neod: ["apps"] }),
			);
			await start();
			await screen.findByText(
				"This was a data disk of neod, and its things are still on it",
			);
			expect(screen.getByRole("dialog").textContent).toContain(
				"On it: documents, photos and 4 more.",
			);
		});

		it.each([
			["only the marker", { marker }],
			["neod's folders with nothing in them", { marker: null, neod: [] }],
		])("%s: a data disk of neod, not one with no files", async (_w, over) => {
			api.disk.data.peek.mutate.mockResolvedValue(only(over));
			await start();
			expect(
				await screen.findByText("This was a data disk of neod"),
			).toBeTruthy();
			const text = screen.getByRole("dialog").textContent;
			expect(text).toContain("neod found nothing it kept there.");
			expect(text).not.toMatch(/no files/i);
			expect(text).not.toContain("That takes");
		});

		it("only the marker, and files of the owner", async () => {
			api.disk.data.peek.mutate.mockResolvedValue(look({ marker }));
			await start();
			expect(
				await screen.findByText(
					"This was a data disk of neod, and there are files on it",
				),
			).toBeTruthy();
		});

		it("a copy is not called the disk itself", async () => {
			api.disk.data.peek.mutate.mockResolvedValue(
				only({ marker: { ...marker, fsUuid: "u2" }, neod: ["other"] }),
			);
			await start();
			expect(
				await screen.findByText("This disk holds a copy of neod's things"),
			).toBeTruthy();
			expect(screen.getByRole("dialog").textContent).toContain(
				"neod kept on it: other things of neod.",
			);
		});
	});

	it("a drive that changed since the look can be looked at again", async () => {
		api.disk.data.peek.mutate.mockResolvedValue(look());
		await start();
		await screen.findByText("This disk holds files");
		await next();
		await next();
		api.disk.data.attach.mutate.mockRejectedValueOnce(
			trpcError("The drive has changed. Look at the list again.", "CONFLICT"),
		);
		await userEvent.click(button("Use this disk"));
		await screen.findByText("Not started");
		api.disk.data.peek.mutate.mockResolvedValue(
			look({ entries: ["music"], more: 0 }),
		);
		await userEvent.click(button("Look again"));
		expect(await screen.findByText("On it: music.")).toBeTruthy();
		expect(screen.queryByText("Not started")).toBeNull();
		expect(api.disk.data.peek.mutate).toHaveBeenCalledTimes(2);
	});

	it("with every place taken it says so, and shows no command that cannot work", async () => {
		disks(
			...DATA_SLOTS.map((slot) =>
				disk({ slot, name: slot, driveId: `other-${slot}` }),
			),
		);
		api.disk.data.peek.mutate.mockResolvedValue(
			look({ cannotKeep: "type", fsType: "crypto_LUKS", entries: [], more: 0 }),
		);
		const dialog = await start();
		expect(
			await within(dialog).findByText(/All 8 places for data disks are taken/),
		).toBeTruthy();
		expect(
			within(dialog).queryByLabelText("the command to use it again"),
		).toBeNull();
	});

	it("files that are kept on an encrypted server are not encrypted: that is said and ticked", async () => {
		api.disk.data.peek.mutate.mockResolvedValue(look({ encrypts: true }));
		await start();
		await screen.findByText("This disk holds files");
		await next();
		expect(button("Next").getAttribute("aria-disabled")).toBe("true");
		await userEvent.click(
			screen.getByRole("checkbox", { name: /not encrypted/ }),
		);
		await next();
		expect(button("Use this disk")).toBeTruthy();
	});

	it("an empty disk is confirmed with its name, without the tick", async () => {
		drives(drive({ table: null, partitions: [] }));
		api.disk.data.peek.mutate.mockResolvedValue(
			look({
				blank: true,
				partitions: [],
				partition: null,
				fsType: null,
				label: null,
				entries: [],
				usedBytes: null,
			}),
		);
		await start();
		await screen.findByText("Nothing is on this disk");
		expect(screen.queryByRole("radio")).toBeNull();
		await next();
		await next();
		expect(screen.queryByRole("checkbox")).toBeNull();
		await userEvent.type(screen.getByLabelText("Type sdb to confirm"), "sdb");
		expect((button("Erase and use") as HTMLButtonElement).disabled).toBe(false);
	});

	it.each([
		["type", { fsType: "exfat" }, "neod cannot keep these files", null],
		["errors", {}, "This disk has errors", null],
		["unchecked", {}, "neod could not look at this disk", null],
		["folder", {}, "There is a folder named neod on this disk", null],
		["no-id", {}, "neod cannot tell this disk from others", null],
		[
			"type",
			{ fsType: "crypto_LUKS" },
			"This disk is encrypted, and this server has no key for it",
			"sudo neo disks use-again disk1 /dev/sdb1",
		],
		[
			"key-here",
			{ fsType: "crypto_LUKS" },
			"This server has a key for this disk",
			"sudo neo disks use-again disk1 /dev/sdb1",
		],
	] as const)(
		"files that cannot be kept say why: %s %j",
		async (cannotKeep, over, title, command) => {
			api.disk.data.peek.mutate.mockResolvedValue(
				look({ cannotKeep, entries: [], more: 0, ...over }),
			);
			const dialog = await start();
			expect(await within(dialog).findByText(title)).toBeTruthy();
			expect(
				screen.getByRole<HTMLInputElement>("radio", { name: /^Keep/ }).disabled,
			).toBe(true);
			const line = within(dialog).queryByLabelText(
				"the command to use it again",
			);
			expect(line?.textContent ?? null).toBe(command);
			expect(dialog.textContent).not.toMatch(JARGON);
			// erasing is never chosen for the owner
			const erase = screen.getByRole<HTMLInputElement>("radio", {
				name: /^Erase/,
			});
			expect(erase.checked).toBe(false);
			expect(button("Next").getAttribute("aria-disabled")).toBe("true");
			expect(button("Next").textContent).toBeTruthy();
			expect(
				screen.getByText("Choose what to do with the files first."),
			).toBeTruthy();
			await userEvent.click(erase);
			expect(button("Next").getAttribute("aria-disabled")).toBeNull();
		},
	);

	it("a set up that fails says whether the files are still there", async () => {
		api.disk.data.peek.mutate.mockResolvedValue(look());
		await start();
		await screen.findByText("This disk holds files");
		await next();
		await next();
		await userEvent.click(button("Use this disk"));
		await waitFor(() => expect(watch.ids()).toContain("j1"));
		watch.emit("j1", {
			state: "failed",
			message: "The disk stopped answering",
			steps: [{ label: "Checking the disk again", state: "failed" }],
		});
		expect(await screen.findByText("Your files are unchanged")).toBeTruthy();
		expect(screen.getByText("The disk stopped answering")).toBeTruthy();
		// again: it looks first, and shows what it finds
		await userEvent.click(button("Try again"));
		expect(await screen.findByText("This disk holds files")).toBeTruthy();
		await next();
		await next();
		await userEvent.click(button("Use this disk"));
		watch.emit("j1", {
			state: "failed",
			message: "x",
			steps: [
				{ label: "Erasing the disk", state: "done" },
				{ label: "Making it ready for files", state: "failed" },
			],
		});
		expect(await screen.findByText("This disk is half made")).toBeTruthy();
	});

	it("carrying on a set up that was cut off takes its place off first when that holds the drive", async () => {
		drives(drive({ changeable: false, lockedReason: "A data disk of neod" }));
		disks(disk({ state: "not-finished", name: "Films" }));
		api.disk.data.peek.mutate.mockResolvedValue(look());
		await open();
		await userEvent.click(
			within(await card("Films")).getByRole("button", {
				name: "Set up again…",
			}),
		);
		await screen.findByText("This disk holds files");
		expect(api.disk.data.clear.mutate).toHaveBeenCalledWith({ slot: "disk1" });
		await next();
		expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Films");
	});
});
