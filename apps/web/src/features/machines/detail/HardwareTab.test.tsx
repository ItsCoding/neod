import type { Disk, MachineDetail } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import {
	CAPACITY,
	DEBIAN,
	detailOf,
	HAOS,
} from "@/features/machines/test-fixtures";
import { trpcError } from "@/test/errors";
import { HardwareTab } from "./HardwareTab";

const mocks = vi.hoisted(() => ({
	hardwareUpdate: vi.fn(),
	expand: vi.fn(),
	capacity: vi.fn(),
	isoList: vi.fn(),
	cdromSet: vi.fn(),
	addDisk: vi.fn(),
	features: vi.fn(),
	webGet: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			hardware: { update: { mutate: mocks.hardwareUpdate } },
			disks: {
				expand: { mutate: mocks.expand },
				add: { mutate: mocks.addDisk },
			},
			cdrom: { set: { mutate: mocks.cdromSet } },
			capacity: { query: mocks.capacity },
			webAddress: { get: { query: mocks.webGet } },
		},
		iso: { list: { query: mocks.isoList } },
		features: { list: { query: mocks.features } },
		network: {
			gateway: { status: { query: vi.fn().mockResolvedValue(null) } },
		},
	},
}));

const GIB = 1024 ** 3;

const VDA: Disk = {
	target: "vda",
	bus: "virtio",
	pool: "neo-vms",
	volume: "dev-debian-01-disk0.qcow2",
	path: "/var/lib/libvirt/images/neo-vms/dev-debian-01-disk0.qcow2",
	format: "qcow2",
	capacityBytes: 100 * GIB,
	allocationBytes: 60 * GIB,
	readonly: false,
};

function renderTab(machine: MachineDetail) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<HardwareTab m={machine} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const debian = () => ({ ...detailOf(DEBIAN), disks: [VDA] });

beforeEach(() => {
	mocks.hardwareUpdate
		.mockReset()
		.mockResolvedValue({ appliedLive: [], pendingRestart: [] });
	mocks.expand.mockReset().mockResolvedValue({ capacityBytes: 150 * GIB });
	mocks.capacity.mockReset().mockResolvedValue(CAPACITY);
	mocks.isoList.mockReset().mockResolvedValue([]);
	mocks.cdromSet.mockReset().mockResolvedValue({ ok: true });
	mocks.addDisk.mockReset().mockResolvedValue({ target: "vdb" });
	mocks.features
		.mockReset()
		.mockResolvedValue(["machines", "gateway", "machines.web-address"]);
	mocks.webGet.mockReset().mockResolvedValue(null);
});

describe("Hardware tab", () => {
	it("expand dialog offers only larger sizes and shows the guest steps after success", async () => {
		const user = userEvent.setup();
		renderTab(debian());
		await user.click(screen.getByRole("button", { name: "Expand disk vda" }));

		const slider = (await screen.findByRole("slider", {
			name: "New disk size",
		})) as HTMLInputElement;
		expect(slider.min).toBe("101");

		const expand = screen.getByRole("button", { name: "Expand disk" });
		await waitFor(() =>
			expect((expand as HTMLButtonElement).disabled).toBe(false),
		);
		await user.click(expand);

		expect(mocks.expand).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "dev-debian-01",
				target: "vda",
				opId: expect.any(String),
			}),
		);
		// The pool size arrived after the dialog opened; the size asked for is still above the current 100 GiB.
		expect(mocks.expand.mock.calls[0]?.[0].newSizeGiB).toBeGreaterThan(100);
		expect(await screen.findByText(/growpart \/dev\/vda 2/)).toBeTruthy();
	});

	it("a guest-side INVALID message is shown in the dialog", async () => {
		mocks.expand.mockRejectedValue(
			trpcError("The new size is not larger than the disk.", "INVALID"),
		);
		const user = userEvent.setup();
		renderTab(debian());
		await user.click(screen.getByRole("button", { name: "Expand disk vda" }));
		const expand = screen.getByRole("button", { name: "Expand disk" });
		await waitFor(() =>
			expect((expand as HTMLButtonElement).disabled).toBe(false),
		);
		await user.click(expand);
		expect(
			await screen.findByText("The new size is not larger than the disk."),
		).toBeTruthy();
	});

	const REPORTS = ", if its system reports it (Linux 5.7 or newer does).";
	it.each([
		["running", { now: true, next: true }, `goes back to the host${REPORTS}`],
		[
			"running",
			{ now: false, next: true },
			`goes back to the host after the machine was off and on again${REPORTS}`,
		],
		[
			"running",
			{ now: true, next: false },
			`goes back to the host until the machine is turned off${REPORTS}`,
		],
		[
			"running",
			{ now: false, next: false },
			"stays with the machine while it runs.",
		],
		[
			"running",
			{ now: false, next: false, why: "its memory is locked" },
			"stays with the machine while it runs: its memory is locked.",
		],
		// an off machine: only its next start counts, whatever it ran with before
		[
			"stopped",
			{ now: true, next: true },
			`goes back to the host from its next start on${REPORTS}`,
		],
		[
			"stopped",
			{ now: false, next: true },
			`goes back to the host from its next start on${REPORTS}`,
		],
		[
			"stopped",
			{ now: false, next: false },
			"stays with the machine while it runs.",
		],
		// its memory was saved: it goes on with what it had
		[
			"stopped",
			{ now: false, next: true, resumes: true },
			`goes back to the host after it was started, turned off and started again${REPORTS}`,
		],
		[
			"stopped",
			{ now: true, next: true, resumes: true },
			`goes back to the host from its next start on${REPORTS}`,
		],
		[
			"stopped",
			{ now: true, next: false, resumes: true },
			`goes back to the host from its next start on until it is turned off${REPORTS}`,
		],
	] as const)(
		"says in one sentence what becomes of freed memory: %s %j",
		(state, freedMemory, end) => {
			renderTab({ ...debian(), state, freedMemory: { ...freedMemory } });
			expect(screen.getByText(/^Memory this machine frees/).textContent).toBe(
				`Memory this machine frees ${end}`,
			);
			// it is no switch, and nothing the owner has to restart for
			expect(screen.queryByRole("switch", { name: /freed|frees/i })).toBeNull();
			expect(screen.queryByText("Restart pending")).toBeNull();
		},
	);

	it("does not promise it for Windows, whose driver does not report freed memory", () => {
		const windows = {
			...debian(),
			os: { family: "windows" as const, label: "Windows 11" },
		};
		renderTab({ ...windows, freedMemory: { now: true, next: true } });
		expect(screen.queryByText(/goes back to the host/)).toBeNull();
		expect(
			screen.getByText(
				"Windows keeps the memory it frees while the machine runs, because its driver does not report it; neod's setting for it does no harm.",
			),
		).toBeTruthy();
	});

	it("names no setting for a Windows machine that does not have it", () => {
		renderTab({
			...debian(),
			os: { family: "windows", label: "Windows 11" },
			freedMemory: { now: false, next: false, why: "its memory is locked" },
		});
		expect(
			screen.getByText(
				"Windows keeps the memory it frees while the machine runs, because its driver does not report it.",
			),
		).toBeTruthy();
	});

	it("says nothing about freed memory for a box that does not tell", () => {
		renderTab(debian());
		expect(screen.queryByText(/Memory this machine frees/)).toBeNull();
	});

	it("Secure Boot switch is not rendered for a running machine", () => {
		renderTab(debian());
		expect(screen.queryByRole("switch", { name: "Secure boot" })).toBeNull();
	});

	it("Secure Boot switch is rendered for a stopped UEFI machine", () => {
		renderTab({ ...detailOf(HAOS), disks: [] });
		expect(screen.getByRole("switch", { name: "Secure boot" })).toBeTruthy();
	});

	it("a refused Secure Boot change keeps its dialog open with the reason", async () => {
		mocks.hardwareUpdate.mockRejectedValue(new Error("The firmware is locked"));
		const user = userEvent.setup();
		renderTab({ ...detailOf(HAOS), disks: [] });
		await user.click(screen.getByRole("switch", { name: "Secure boot" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: /^Turn o/ }));
		expect(
			await within(dialog).findByText(/The firmware is locked/),
		).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("memory above the maximum on a running machine explains the restart", () => {
		renderTab(debian());
		const memory = screen.getByRole("slider", { name: "Memory in gigabytes" });
		fireEvent.change(memory, { target: { value: "16" } });
		const note = screen.getByText(/Above the maximum/);
		expect(note.textContent).toMatch(/restart/);
	});

	it("saves the CPU, memory and display changes together with one Save", async () => {
		mocks.hardwareUpdate.mockResolvedValue({
			appliedLive: [],
			pendingRestart: ["vcpus"],
		});
		const user = userEvent.setup();
		renderTab(debian());
		expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Apply / })).toBeNull();
		fireEvent.change(screen.getByRole("slider", { name: "Virtual CPUs" }), {
			target: { value: "6" },
		});
		await user.selectOptions(
			screen.getByLabelText("Keyboard layout"),
			"German (Swiss)",
		);
		expect(screen.getByText("2 unsaved changes")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.hardwareUpdate).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "dev-debian-01",
					patch: { vcpus: 6, keymap: "de-ch" },
				}),
			),
		);
		expect(mocks.hardwareUpdate).toHaveBeenCalledTimes(1);
		expect(await screen.findByText("Saved. Restart to apply.")).toBeTruthy();
	});

	it("Discard puts the form back to what is saved", async () => {
		const user = userEvent.setup();
		renderTab(debian());
		fireEvent.change(screen.getByRole("slider", { name: "Virtual CPUs" }), {
			target: { value: "6" },
		});
		await user.click(screen.getByRole("button", { name: "Discard" }));
		expect(
			(screen.getByRole("slider", { name: "Virtual CPUs" }) as HTMLInputElement)
				.value,
		).toBe(String(DEBIAN.vcpus));
		expect(mocks.hardwareUpdate).not.toHaveBeenCalled();
	});

	it("no longer renders the web address block (it lives in the Publishing tab)", async () => {
		renderTab(debian());
		await screen.findByText("Network");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByText("Web address (optional)")).toBeNull();
		expect(mocks.webGet).not.toHaveBeenCalled();
	});
});

describe("Hardware tab clipboard switch", () => {
	const SWITCH = "Share clipboard with the console";

	it("shows the saved setting with the snapshot note, and sends the change", async () => {
		mocks.hardwareUpdate.mockResolvedValue({
			appliedLive: [],
			pendingRestart: ["clipboard"],
		});
		const user = userEvent.setup();
		renderTab(debian());
		const sw = screen.getByRole("switch", { name: SWITCH }) as HTMLInputElement;
		expect(sw.checked).toBe(true);
		expect(
			screen.getByText(
				"Needed for copy and paste in the console. While it is on, snapshots of the running machine cannot include its memory.",
			),
		).toBeTruthy();
		await user.click(sw);
		expect(mocks.hardwareUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "dev-debian-01",
				patch: { clipboard: false },
			}),
		);
		expect(
			await screen.findByText("Clipboard saved. Restart to apply."),
		).toBeTruthy();
	});

	it("hardware switch shows pending restart", () => {
		renderTab({
			...debian(),
			clipboard: false,
			pendingRestart: ["clipboard"],
		});
		const banner = screen.getByText(
			/will take effect after the machine restarts/,
		);
		expect(banner.textContent).toContain("Clipboard");
		expect(
			(screen.getByRole("switch", { name: SWITCH }) as HTMLInputElement)
				.checked,
		).toBe(false);
		expect(screen.getByText(/Restart to apply/)).toBeTruthy();
	});

	it("a stopped machine applies at once", () => {
		renderTab({ ...detailOf(HAOS), disks: [], clipboard: false });
		expect(screen.getByRole("switch", { name: SWITCH })).toBeTruthy();
		expect(screen.queryByText(/Restart to apply/)).toBeNull();
	});
});

describe("Hardware tab disk usage", () => {
	it("each disk shows how much of it is written on the host", () => {
		renderTab(debian());
		const bar = screen.getByRole("progressbar", { name: "Disk vda written" });
		expect(bar.getAttribute("aria-valuenow")).toBe("60");
		expect(screen.getByText("64 GB")).toBeTruthy();
		expect(screen.getByText(/of 107 GB/)).toBeTruthy();
	});
});

describe("Hardware tab sizes in one unit", () => {
	it("Expand disk: the slider, the sizes and the result read in base-1000 GB, and the request keeps GiB", async () => {
		const user = userEvent.setup();
		renderTab(debian());
		await user.click(screen.getByRole("button", { name: "Expand disk vda" }));
		const slider = (await screen.findByRole("slider", {
			name: "New disk size",
		})) as HTMLInputElement;
		await waitFor(() => expect(Number(slider.max)).toBeGreaterThan(120));
		fireEvent.change(slider, { target: { value: "120" } });
		const dialog = screen.getByRole("dialog");
		// 100 GiB now = 107 GB, 120 GiB = 129 GB, +20 GiB = 21 GB.
		expect(slider.getAttribute("aria-valuetext")).toBe("129 GB");
		expect(
			within(dialog).getByText("Current size").nextSibling?.textContent,
		).toBe("107 GB");
		expect(
			within(dialog).getByText("New size", { selector: "small" }).nextSibling
				?.textContent,
		).toBe("129 GB");
		expect(within(dialog).getByText("+21 GB")).toBeTruthy();
		expect(within(dialog).getByText(/107 GB now/)).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Expand disk" }),
		);
		expect(mocks.expand).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "dev-debian-01",
				target: "vda",
				newSizeGiB: 120,
			}),
		);
		expect(await within(dialog).findByText("Disk is now 129 GB")).toBeTruthy();
	});

	it("Expand disk: a disk that is not a whole number of GiB shows its real growth", async () => {
		const user = userEvent.setup();
		// 100.5 GiB: growing to 101 GiB adds 0.5 GiB (537 MB), not the 1 GiB (1.1 GB) of 101 - floor(100.5).
		renderTab({
			...debian(),
			disks: [{ ...VDA, capacityBytes: 100.5 * GIB }],
		});
		await user.click(screen.getByRole("button", { name: "Expand disk vda" }));
		const slider = (await screen.findByRole("slider", {
			name: "New disk size",
		})) as HTMLInputElement;
		await waitFor(() => expect(Number(slider.max)).toBeGreaterThan(101));
		fireEvent.change(slider, { target: { value: "101" } });
		const dialog = screen.getByRole("dialog");
		expect(within(dialog).getByText("+537 MB")).toBeTruthy();
	});

	it("Expand disk: a size above the free pool names both sizes in the same unit", async () => {
		mocks.capacity.mockResolvedValue({
			...CAPACITY,
			pool: { ...CAPACITY.pool, availableBytes: 30 * GIB },
		});
		const user = userEvent.setup();
		renderTab(debian());
		await user.click(screen.getByRole("button", { name: "Expand disk vda" }));
		const slider = (await screen.findByRole("slider", {
			name: "New disk size",
		})) as HTMLInputElement;
		await waitFor(() => expect(slider.max).toBe("130"));
		expect(slider.getAttribute("aria-valuetext")).toBe("140 GB");
		expect(screen.queryByText(/Not enough space/)).toBeNull();
	});

	it("Add disk: the slider reads in GB and the request keeps GiB", async () => {
		const user = userEvent.setup();
		renderTab(debian());
		await user.click(screen.getByRole("button", { name: "Add disk" }));
		const dialog = await screen.findByRole("dialog");
		const slider = within(dialog).getByRole("slider", { name: "Disk size" });
		expect(slider.getAttribute("aria-valuetext")).toBe("54 GB");
		await user.click(within(dialog).getByRole("button", { name: "Add disk" }));
		await waitFor(() =>
			expect(mocks.addDisk).toHaveBeenCalledWith(
				expect.objectContaining({ name: "dev-debian-01", sizeGiB: 50 }),
			),
		);
	});

	it("Memory: the sliders and the limit text agree, and the patch keeps MiB", async () => {
		const user = userEvent.setup();
		renderTab(debian());
		const memory = screen.getByRole("slider", { name: "Memory in gigabytes" });
		const max = screen.getByRole("slider", {
			name: "Maximum memory in gigabytes",
		});
		expect(memory.getAttribute("aria-valuetext")).toBe("8.6 GB");
		expect(max.getAttribute("aria-valuetext")).toBe("8.6 GB");
		fireEvent.change(memory, { target: { value: "16" } });
		expect(memory.getAttribute("aria-valuetext")).toBe("17.2 GB");
		expect(
			screen.getByText(/Above the maximum: 8\.6 GB is the limit/),
		).toBeTruthy();
		fireEvent.change(memory, { target: { value: "4.25" } });
		expect(memory.getAttribute("aria-valuetext")).toBe("4.6 GB");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.hardwareUpdate).toHaveBeenCalledWith(
				expect.objectContaining({ patch: { memoryMiB: 4352 } }),
			),
		);
	});
});
