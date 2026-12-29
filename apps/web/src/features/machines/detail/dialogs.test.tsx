import type { Disk, Machine } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import {
	CAPACITY,
	DEBIAN,
	detailOf,
	ISO_IMAGES,
	SEED_MACHINES,
} from "@/features/machines/test-fixtures";
import { StepDisk } from "@/features/machines/wizard/StepDisk";
import { initialState } from "@/features/machines/wizard/state";
import { AddDiskDialog } from "./AddDiskDialog";
import { cloneInput } from "./CloneDialog";
import { DeleteDialog } from "./DeleteDialog";

const mocks = vi.hoisted(() => ({
	remove: vi.fn(),
	power: vi.fn(),
	list: vi.fn(),
	watch: vi.fn(),
	create: vi.fn(),
	places: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			delete: { mutate: mocks.remove },
			power: { mutate: mocks.power },
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
			create: { mutate: mocks.create },
			places: { query: mocks.places },
		},
	},
}));

const STOPPED = { ...DEBIAN, state: "stopped" as const };

function deleteDialog(
	machine: Machine,
	onDeleted: () => void,
	onClose: () => void,
) {
	return (
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<DeleteDialog
					machine={detailOf(machine)}
					onClose={onClose}
					onDeleted={onDeleted}
				/>
			</ToastProvider>
		</QueryClientProvider>
	);
}

const queryClient = new QueryClient();

/** A machine that runs cannot be deleted, so the default is a stopped one. */
function renderDialog(machine: Machine = STOPPED) {
	const onDeleted = vi.fn();
	const onClose = vi.fn();
	const view = render(deleteDialog(machine, onDeleted, onClose));
	return {
		onDeleted,
		onClose,
		rerenderWith: (next: Machine) =>
			view.rerender(deleteDialog(next, onDeleted, onClose)),
	};
}

beforeEach(() => {
	mocks.remove.mockReset().mockResolvedValue({ ok: true });
	mocks.power.mockReset().mockResolvedValue({ ok: true });
	mocks.list.mockReset().mockResolvedValue(SEED_MACHINES);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.create.mockReset().mockResolvedValue({ jobId: "abcdefghijkl" });
});

describe("delete dialog", () => {
	it("delete keeps disks unless ticked and needs the typed name", async () => {
		const user = userEvent.setup();
		const { onDeleted } = renderDialog();

		const disks = screen.getByRole("checkbox", {
			name: /Also delete its disks/,
		});
		expect((disks as HTMLInputElement).checked).toBe(false);

		const confirm = screen.getByRole("button", { name: "Delete machine" });
		expect((confirm as HTMLButtonElement).disabled).toBe(true);

		await user.type(screen.getByPlaceholderText(DEBIAN.name), DEBIAN.name);
		await waitFor(() =>
			expect((confirm as HTMLButtonElement).disabled).toBe(false),
		);
		await user.click(confirm);

		expect(mocks.remove).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "dev-debian-01",
				deleteDisks: false,
				opId: expect.any(String),
			}),
		);
		await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
	});

	it("deletes the disks when the box is ticked", async () => {
		const user = userEvent.setup();
		renderDialog();
		await user.click(
			screen.getByRole("checkbox", { name: /Also delete its disks/ }),
		);
		await user.type(screen.getByPlaceholderText(DEBIAN.name), DEBIAN.name);
		await user.click(screen.getByRole("button", { name: "Delete machine" }));
		await waitFor(() =>
			expect(mocks.remove).toHaveBeenCalledWith(
				expect.objectContaining({ deleteDisks: true }),
			),
		);
	});

	it("is disabled while the machine runs, with the reason", async () => {
		const user = userEvent.setup();
		renderDialog(DEBIAN);
		await user.type(screen.getByPlaceholderText(DEBIAN.name), DEBIAN.name);
		const del = screen.getByRole("button", { name: "Delete machine" });
		expect(del.getAttribute("aria-disabled")).toBe("true");
		await user.click(del);
		expect(mocks.remove).not.toHaveBeenCalled();
		expect(
			screen.getByRole("button", { name: "Shut down and delete" }),
		).toBeTruthy();
	});

	it("Shut down and delete asks for a shutdown, then deletes once it has stopped", async () => {
		const user = userEvent.setup();
		const { rerenderWith, onDeleted } = renderDialog(DEBIAN);
		await user.type(screen.getByPlaceholderText(DEBIAN.name), DEBIAN.name);
		await user.click(
			screen.getByRole("button", { name: "Shut down and delete" }),
		);
		await waitFor(() =>
			expect(mocks.power).toHaveBeenCalledWith(
				expect.objectContaining({ name: DEBIAN.name, action: "shutdown" }),
			),
		);
		expect(mocks.remove).not.toHaveBeenCalled();
		rerenderWith(STOPPED);
		await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
	});
});

describe("no NVMe disks (libvirt 11 cannot attach them)", () => {
	const busValues = (select: HTMLElement) =>
		within(select)
			.getAllByRole("option")
			.map((o) => o.getAttribute("value"));

	it("add disk offers VirtIO and SATA only", () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<AddDiskDialog machine={detailOf(DEBIAN)} onClose={() => {}} />
				</ToastProvider>
			</QueryClientProvider>,
		);
		const options = screen.getAllByRole("option").map((o) => o.textContent);
		expect(options.join("|")).toMatch(/VirtIO/);
		expect(options.join("|")).toMatch(/SATA/);
		expect(options.join("|")).not.toMatch(/NVMe/i);
	});

	it("the wizard's disk step offers VirtIO and SATA only", () => {
		render(
			<StepDisk
				state={initialState({
					taken: [],
					isos: ISO_IMAGES,
					machines: SEED_MACHINES,
					bridged: false,
					natAvailable: true,
				})}
				capacity={CAPACITY}
				onChange={() => {}}
			/>,
		);
		expect(busValues(screen.getByRole("combobox"))).toEqual(["virtio", "sata"]);
	});

	it("a clone of a machine on an NVMe disk gets a VirtIO disk", () => {
		const nvme: Disk = {
			target: "nvme0n1",
			bus: "nvme",
			pool: "neo-vms",
			volume: "x-disk0.qcow2",
			path: "/var/lib/libvirt/images/neo-vms/x-disk0.qcow2",
			format: "qcow2",
			capacityBytes: 10 * 1024 ** 3,
			allocationBytes: 1024 ** 3,
			readonly: false,
		};
		const input = cloneInput(
			{ ...detailOf(DEBIAN), disks: [nvme] },
			"copy",
			"00000000-0000-4000-8000-000000000002",
			true,
		);
		expect(input.diskBus).toBe("virtio");
	});
});

describe("clone input", () => {
	it("is a full clone with the source's OS, vCPUs, memory and disk size", () => {
		const disk: Disk = {
			target: "vda",
			bus: "virtio",
			pool: "neo-vms",
			volume: "dev-debian-01-disk0.qcow2",
			path: "/var/lib/libvirt/images/neo-vms/dev-debian-01-disk0.qcow2",
			format: "qcow2",
			capacityBytes: 100 * 1024 ** 3,
			allocationBytes: 60 * 1024 ** 3,
			readonly: false,
		};
		const detail = { ...detailOf(DEBIAN), disks: [disk] };
		const input = cloneInput(
			detail,
			"dev-debian-01-clone",
			"00000000-0000-4000-8000-000000000001",
			true,
		);
		expect(input).toMatchObject({
			name: "dev-debian-01-clone",
			preset: "linux",
			source: { kind: "clone", from: "dev-debian-01" },
			vcpus: 4,
			memoryMiB: 8192,
			diskGiB: 100,
			startAfter: false,
			ownIdentity: true,
		});
	});
});

describe("deleting a machine with a disk on a data disk", () => {
	it("says that the file stays there, until its disks are to go too", async () => {
		mocks.places.mockResolvedValue([
			{
				place: "disk1",
				name: "Films",
				ready: true,
				totalBytes: 1,
				freeBytes: 1,
			},
		]);
		const machine = detailOf(STOPPED);
		const disk: Disk = {
			target: "vda",
			bus: "virtio",
			pool: "neo-disk1",
			volume: "vm-1.qcow2",
			path: "/srv/disks/disk1/neod/machines/vm-1.qcow2",
			format: "qcow2",
			capacityBytes: 1,
			allocationBytes: 1,
			readonly: false,
		};
		render(
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<DeleteDialog
						machine={{
							...machine,
							box: "local",
							disks: [disk],
						}}
						onClose={() => {}}
						onDeleted={() => {}}
					/>
				</ToastProvider>
			</QueryClientProvider>,
		);
		const dialog = screen.getByRole("dialog");
		await waitFor(() =>
			expect(dialog.textContent).toContain(
				"vm-1.qcow2 stays on Films and takes space there.",
			),
		);
		await userEvent.click(
			screen.getByRole("checkbox", { name: /Also delete its disks/ }),
		);
		expect(dialog.textContent).not.toContain("stays on Films");
	});
});

describe("deleting a machine that was moved", () => {
	it("says that the original stays, and that it is the only copy without this machine", () => {
		render(
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<DeleteDialog
						machine={detailOf(STOPPED)}
						originalOn="neo-host"
						onClose={() => {}}
						onDeleted={() => {}}
					/>
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByRole("dialog").textContent).toContain(
			"The original of this machine is kept on neo-host, and deleting the machine does not delete it. Without this machine it is the only copy.",
		);
	});
});
