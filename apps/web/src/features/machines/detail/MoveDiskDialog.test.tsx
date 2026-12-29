import type {
	Disk,
	JobView,
	MachineDetail,
	MachinePlaceView,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { CAPACITY, DEBIAN, detailOf } from "@/features/machines/test-fixtures";
import { trpcError } from "@/test/errors";
import { HardwareTab } from "./HardwareTab";

const mocks = vi.hoisted(() => ({
	places: vi.fn(),
	move: vi.fn(),
	addDisk: vi.fn(),
	jobs: vi.fn(),
	cancel: vi.fn(),
	watch: vi.fn(),
	capacity: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			places: { query: mocks.places },
			disks: {
				move: { mutate: mocks.move },
				add: { mutate: mocks.addDisk },
			},
			capacity: { query: mocks.capacity },
			webAddress: { get: { query: vi.fn().mockResolvedValue(null) } },
		},
		jobs: {
			list: { query: mocks.jobs },
			cancel: { mutate: mocks.cancel },
			watch: { subscribe: mocks.watch },
		},
		iso: { list: { query: vi.fn().mockResolvedValue([]) } },
		features: { list: { query: vi.fn().mockResolvedValue(["machines"]) } },
	},
}));

const GB = 1000 ** 3;
const NAME = DEBIAN.name;
const JOB = "abcdefghijkl";

const VDA: Disk = {
	target: "vda",
	bus: "virtio",
	pool: "neo-vms",
	volume: `${NAME}-disk0.qcow2`,
	path: `/var/lib/libvirt/images/neo-vms/${NAME}-disk0.qcow2`,
	format: "qcow2",
	capacityBytes: 100 * GB,
	allocationBytes: 60 * GB,
	readonly: false,
};
const FOREIGN: Disk = {
	...VDA,
	pool: null,
	volume: null,
	path: "/mnt/ssd/vm-1.qcow2",
};
const place = (over: Partial<MachinePlaceView>): MachinePlaceView => ({
	place: "system",
	name: "System disk",
	ready: true,
	totalBytes: 900 * GB,
	freeBytes: 500 * GB,
	...over,
});
const FILMS = place({ place: "disk1", name: "Films", freeBytes: 600 * GB });

function job(over: Partial<JobView> = {}): JobView {
	return {
		id: JOB,
		kind: "machine.disk-move",
		state: "running",
		progress: 40,
		message: "Copying",
		steps: [{ label: "Copy the disk", state: "running" }],
		target: `${NAME} vda`,
		createdAt: 1,
		updatedAt: 2,
		result: null,
		...over,
	};
}
let onData: ((view: JobView) => void) | undefined;

const machine = (over: Partial<MachineDetail> = {}): MachineDetail => ({
	...detailOf(DEBIAN),
	state: "stopped",
	snapshotCount: 0,
	disks: [VDA],
	...over,
});

function renderTab(m: MachineDetail) {
	render(
		<QueryClientProvider
			client={
				new QueryClient({
					defaultOptions: {
						queries: { retry: false },
						mutations: { retry: false },
					},
				})
			}
		>
			<ToastProvider>
				<HardwareTab m={m} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

async function open() {
	const user = userEvent.setup();
	await user.click(
		await screen.findByRole("button", { name: "Move disk vda" }),
	);
	return { user, dialog: await screen.findByRole("dialog") };
}
const go = (dialog: HTMLElement) =>
	within(dialog).getByRole("button", { name: "Move disk" });
const reason = (button: HTMLElement) =>
	document.getElementById(button.getAttribute("aria-describedby") ?? "")
		?.textContent;

beforeEach(() => {
	onData = undefined;
	mocks.places.mockReset().mockResolvedValue([place({}), FILMS]);
	mocks.move.mockReset().mockResolvedValue({ jobId: JOB });
	mocks.addDisk.mockReset().mockResolvedValue({ target: "vdb" });
	mocks.jobs.mockReset().mockResolvedValue([]);
	mocks.cancel.mockReset().mockResolvedValue({ ok: true });
	mocks.capacity.mockReset().mockResolvedValue(CAPACITY);
	mocks.watch
		.mockReset()
		.mockImplementation(
			(_input: unknown, next: { onData(view: JobView): void }) => {
				onData = next.onData;
				return { unsubscribe: () => {} };
			},
		);
});

describe("the place of a disk", () => {
	it("is shown, and with the system disk alone there is nothing to move to", async () => {
		mocks.places.mockResolvedValue([place({})]);
		renderTab(machine());
		expect(await screen.findByText("Lies on System disk")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Move disk vda" })).toBeNull();
		await waitFor(() => expect(mocks.places).toHaveBeenCalled());
	});

	it("says when the data disk is not connected", async () => {
		mocks.places.mockResolvedValue([place({}), { ...FILMS, ready: false }]);
		renderTab(machine({ disks: [{ ...VDA, pool: "neo-disk1" }] }));
		expect(
			await screen.findByText("Lies on Films (not connected)"),
		).toBeTruthy();
	});

	it("a machine of another box has no places here", async () => {
		renderTab(machine({ box: "box-00000b02" }));
		await screen.findByText("vda");
		expect(mocks.places).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: /Move disk/ })).toBeNull();
	});

	it("a disk outside neod's folders says why it is not backed up, and can be brought in with the system disk alone", async () => {
		mocks.places.mockResolvedValue([place({})]);
		renderTab(machine({ disks: [FOREIGN] }));
		expect(await screen.findByText(/so it is not backed up/)).toBeTruthy();
		const { user, dialog } = await open();
		expect(
			within(dialog).getByText(/The old file is not touched/),
		).toBeTruthy();
		await user.click(go(dialog));
		await waitFor(() => expect(mocks.move).toHaveBeenCalledTimes(1));
		// no path is sent: where the disk lies now is the server's to know
		expect(mocks.move.mock.calls[0]?.[0]).toEqual({
			name: NAME,
			target: "vda",
			to: "system",
			shutDown: false,
			opId: expect.any(String),
		});
		act(() =>
			onData?.(job({ state: "succeeded", result: { oldFile: FOREIGN.path } })),
		);
		expect(await within(dialog).findByText("The disk was moved")).toBeTruthy();
		expect(within(dialog).getByText(FOREIGN.path)).toBeTruthy();
	});

	it.each([
		["a whole drive", { path: "/dev/disk/by-id/ata-1", format: "raw" }],
		["another format", { format: "vmdk" }],
	])("%s is not offered to be brought in", async (_what, over) => {
		mocks.places.mockResolvedValue([place({}), FILMS]);
		renderTab(machine({ disks: [{ ...FOREIGN, ...over }] }));
		expect(await screen.findByText(/not a disk file neod can/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Move disk/ })).toBeNull();
	});

	it("a machine that is moved and did not start: the end says so", async () => {
		mocks.places.mockResolvedValue([place({}), FILMS]);
		renderTab(machine());
		const { user, dialog } = await open();
		await user.click(go(dialog));
		await waitFor(() => expect(mocks.move).toHaveBeenCalledTimes(1));
		act(() =>
			onData?.(
				job({ state: "succeeded", result: { said: "vm-1 did not start" } }),
			),
		);
		expect(await within(dialog).findByText(/vm-1 did not start/)).toBeTruthy();
	});
});

describe("Move disk", () => {
	it("a stopped machine: the other place with its room, the progress, and the end", async () => {
		renderTab(machine());
		const { user, dialog } = await open();
		const select = within(dialog).getByRole("combobox", { name: "Move to" });
		expect(within(select).getAllByRole("option")).toHaveLength(1);
		expect(select.textContent).toBe("Films · 600 GB free");
		expect(within(dialog).queryByRole("checkbox")).toBeNull();
		await user.click(go(dialog));
		await waitFor(() => expect(onData).toBeDefined());
		expect(mocks.move).toHaveBeenCalledWith(
			expect.objectContaining({ to: "disk1", shutDown: false }),
		);
		act(() => onData?.(job()));
		expect(
			within(dialog).getByRole("progressbar").getAttribute("aria-valuenow"),
		).toBe("40");
		act(() => onData?.(job({ state: "succeeded", result: {} })));
		expect(
			await within(dialog).findByText(/The old file is still there/),
		).toBeTruthy();
		expect(within(dialog).getByRole("button", { name: "Done" })).toBeTruthy();
	});

	it("a running machine is only shut down when the box is ticked", async () => {
		renderTab(machine({ state: "running" }));
		const { user, dialog } = await open();
		expect(reason(go(dialog))).toMatch(/has to be off for this/);
		await user.click(go(dialog));
		expect(mocks.move).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("checkbox"));
		await user.click(go(dialog));
		await waitFor(() =>
			expect(mocks.move).toHaveBeenCalledWith(
				expect.objectContaining({ shutDown: true }),
			),
		);
	});

	it("is held back with snapshots, without room, and when the other disk is not connected", async () => {
		mocks.places.mockResolvedValue([
			place({}),
			{ ...FILMS, freeBytes: 10 * GB },
		]);
		renderTab(machine());
		const { dialog } = await open();
		expect(reason(go(dialog))).toBe("Films has not enough room for this disk.");
	});

	it("is held back while the machine has snapshots", async () => {
		renderTab(machine({ snapshotCount: 2 }));
		const { dialog } = await open();
		expect(reason(go(dialog))).toMatch(/Delete them first/);
	});

	it("is held back while the only other disk is not connected", async () => {
		mocks.places.mockResolvedValue([place({}), { ...FILMS, ready: false }]);
		renderTab(machine());
		const { dialog } = await open();
		expect(reason(go(dialog))).toBe(
			"There is no other place that is connected.",
		);
	});

	it("shows the refusal of the server, and the message of a move that failed", async () => {
		mocks.move.mockRejectedValueOnce(
			trpcError("vm-1 has a saved state", "CONFLICT"),
		);
		renderTab(machine());
		const { user, dialog } = await open();
		await user.click(go(dialog));
		expect(
			await within(dialog).findByText("vm-1 has a saved state"),
		).toBeTruthy();
		await user.click(go(dialog));
		await waitFor(() => expect(onData).toBeDefined());
		act(() =>
			onData?.(job({ state: "failed", message: "The copy is not the same" })),
		);
		expect(
			await within(dialog).findByText("The copy is not the same"),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Try again" }),
		).toBeTruthy();
	});

	it("a move that runs is on the tab, and the dialog opens on it and can stop it", async () => {
		mocks.jobs.mockResolvedValue([job(), job({ kind: "vm.backup" })]);
		renderTab(machine());
		expect(await screen.findByText("Moving this disk")).toBeTruthy();
		const { user, dialog } = await open();
		expect(mocks.watch).toHaveBeenCalledWith({ id: JOB }, expect.anything());
		act(() => onData?.(job()));
		await user.click(
			within(dialog).getByRole("button", { name: "Stop the move" }),
		);
		expect(mocks.cancel).toHaveBeenCalledWith({ id: JOB });
	});
});

it("Expand disk grows into the room of the data disk the disk lies on", async () => {
	mocks.places.mockResolvedValue([
		place({ freeBytes: 0 }),
		{ ...FILMS, freeBytes: 50 * 1024 ** 3 },
	]);
	const user = userEvent.setup();
	renderTab(
		machine({
			disks: [{ ...VDA, pool: "neo-disk1", capacityBytes: 100 * 1024 ** 3 }],
		}),
	);
	await user.click(
		await screen.findByRole("button", { name: "Expand disk vda" }),
	);
	const slider = await screen.findByRole<HTMLInputElement>("slider", {
		name: "New disk size",
	});
	await waitFor(() => expect(slider.max).toBe("150"));
});

it("Add disk asks for the place, and sends it only when it is not the system disk", async () => {
	const user = userEvent.setup();
	renderTab(machine());
	await screen.findByRole("button", { name: "Move disk vda" });
	await user.click(screen.getByRole("button", { name: "Add disk" }));
	const dialog = await screen.findByRole("dialog");
	await user.selectOptions(
		within(dialog).getByRole("combobox", { name: "Place" }),
		"disk1",
	);
	await user.click(within(dialog).getByRole("button", { name: "Add disk" }));
	await waitFor(() =>
		expect(mocks.addDisk).toHaveBeenCalledWith(
			expect.objectContaining({ place: "disk1" }),
		),
	);
});
