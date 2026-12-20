import type { JobView, MachineDetail } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEBIAN, detailOf, HAOS } from "@/features/machines/test-fixtures";
import { ExportDialog } from "./ExportDialog";

type Observer = { onData: (view: JobView) => void; onError: () => void };

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	start: vi.fn(),
	list: vi.fn(),
	remove: vi.fn(),
	watch: vi.fn(),
	nasGet: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		iso: { nas: { get: { query: mocks.nasGet } } },
		machines: {
			export: { mutate: mocks.start },
			exports: {
				list: { query: mocks.list },
				delete: { mutate: mocks.remove },
			},
		},
		jobs: { watch: { subscribe: mocks.watch } },
	},
}));

let observer: Observer | undefined;
const view = (over: Partial<JobView>): JobView => ({
	id: "abcdefghijkl",
	kind: "disk.export",
	state: "running",
	progress: 40,
	message: "40 %",
	steps: [{ label: "Convert the disk", state: "running" }],
	target: "haos",
	createdAt: 1,
	updatedAt: 1,
	result: null,
	...over,
});

const withDisk = (base: typeof HAOS): MachineDetail => ({
	...detailOf(base),
	disks: [
		{
			target: "vda",
			bus: "virtio",
			pool: "neo-vms",
			volume: "haos.qcow2",
			path: "/var/lib/libvirt/neo-vms/haos.qcow2",
			format: "qcow2",
			capacityBytes: 32 * 1024 ** 3,
			allocationBytes: 4 * 1024 ** 3,
			readonly: false,
		},
	],
});

function renderDialog(machine: MachineDetail, onClose = vi.fn()) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ExportDialog machine={machine} onClose={onClose} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	observer = undefined;
	mocks.features
		.mockReset()
		.mockResolvedValue(["machines", "machines.export", "machines.iso-nas"]);
	mocks.start.mockReset().mockResolvedValue({ jobId: "abcdefghijkl" });
	mocks.list.mockReset().mockResolvedValue([]);
	mocks.remove.mockReset().mockResolvedValue({ ok: true });
	mocks.nasGet
		.mockReset()
		.mockResolvedValue({ mount: null, folder: "", includeSubfolders: false });
	mocks.watch
		.mockReset()
		.mockImplementation((_input: unknown, next: Observer) => {
			observer = next;
			return { unsubscribe: () => {} };
		});
});

describe("export dialog", () => {
	it("starts an export of the chosen format and links the finished file", async () => {
		const user = userEvent.setup();
		renderDialog(withDisk(HAOS));
		await user.click(screen.getByRole("button", { name: "VHDX" }));
		await user.click(screen.getByRole("button", { name: "Export" }));
		expect(mocks.start).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "haos",
				target: "vda",
				format: "vhdx",
				destination: "exports",
				opId: expect.any(String),
			}),
		);
		await waitFor(() => expect(observer).toBeDefined());
		act(() => observer?.onData(view({})));
		expect(await screen.findByRole("progressbar")).toBeTruthy();
		act(() =>
			observer?.onData(
				view({
					state: "succeeded",
					progress: 100,
					result: {
						file: "haos-vda-20261030-1432.vhdx",
						sizeBytes: 5,
						destination: "exports",
					},
				}),
			),
		);
		const link = await screen.findByRole("link", {
			name: "Download haos-vda-20261030-1432.vhdx",
		});
		expect(link.getAttribute("href")).toBe(
			"/download/export/haos-vda-20261030-1432.vhdx",
		);
	});

	it("a running machine can be exported: the dialog says it keeps running and the copy is the state at the start", async () => {
		const user = userEvent.setup();
		renderDialog(withDisk(DEBIAN as unknown as typeof HAOS));
		expect(
			await screen.findByText(
				/The machine keeps running; the copy is the state at the start of the export, crash-consistent like pulling the plug/,
			),
		).toBeTruthy();
		expect(screen.queryByText(/Shut it down first/)).toBeNull();
		expect(screen.getByText(/in the machine storage/)).toBeTruthy();
		const button = screen.getByRole("button", { name: "Export" });
		expect((button as HTMLButtonElement).disabled).toBe(false);
		await user.click(button);
		expect(mocks.start).toHaveBeenCalledWith(
			expect.objectContaining({ name: "dev-debian-01", target: "vda" }),
		);
	});

	it("a stopped machine gets no running note and no extra space note", async () => {
		renderDialog(withDisk(HAOS));
		await screen.findByRole("button", { name: "Export" });
		expect(screen.queryByText(/keeps running/)).toBeNull();
		expect(screen.queryByText(/in the machine storage/)).toBeNull();
	});

	it("offers the NAS only when a NAS folder is set", async () => {
		mocks.nasGet.mockResolvedValue({
			mount: "nas",
			folder: "exports",
			includeSubfolders: false,
		});
		const user = userEvent.setup();
		renderDialog(withDisk(HAOS));
		await user.click(await screen.findByRole("button", { name: "NAS" }));
		await user.click(screen.getByRole("button", { name: "Export" }));
		expect(mocks.start).toHaveBeenCalledWith(
			expect.objectContaining({ destination: "nas" }),
		);
	});

	it("shows a failed export and the server's refusal", async () => {
		mocks.start.mockRejectedValueOnce(new Error("Not enough free disk space"));
		const user = userEvent.setup();
		renderDialog(withDisk(HAOS));
		await user.click(screen.getByRole("button", { name: "Export" }));
		expect(await screen.findByText("Not enough free disk space")).toBeTruthy();
	});

	it("lists earlier exports and deletes one", async () => {
		mocks.list.mockResolvedValue([
			{ file: "haos-vda-20261030-1432.vmdk", sizeBytes: 1024, createdAt: 1 },
		]);
		const user = userEvent.setup();
		renderDialog(withDisk(HAOS));
		await user.click(
			await screen.findByRole("button", {
				name: "Delete haos-vda-20261030-1432.vmdk",
			}),
		);
		expect(mocks.remove).toHaveBeenCalledWith({
			file: "haos-vda-20261030-1432.vmdk",
		});
	});
});
