import type { MachineDetail, Snapshot } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	DEBIAN,
	detailOf,
	HAOS,
	WIN11,
} from "@/features/machines/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { snapshotNameProblem, snapshotStamp } from "./SnapshotDialogs";
import { SnapshotsTab } from "./SnapshotsTab";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	create: vi.fn(),
	revert: vi.fn(),
	remove: vi.fn(),
	power: vi.fn(),
	hostInfo: vi.fn(),
	get: vi.fn(),
	features: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			snapshots: {
				list: { query: mocks.list },
				create: { mutate: mocks.create },
				revert: { mutate: mocks.revert },
				delete: { mutate: mocks.remove },
			},
			power: { mutate: mocks.power },
			get: { query: mocks.get },
		},
		host: { info: { query: mocks.hostInfo } },
		features: { list: { query: mocks.features } },
	},
}));

const NOW = Date.now();
const snap = (over: Partial<Snapshot> & { name: string }): Snapshot => ({
	description: "",
	createdAt: NOW - 3_600_000,
	state: "shutoff",
	includesMemory: false,
	kind: "internal",
	parent: null,
	current: false,
	sizeBytes: null,
	memoryBytes: null,
	...over,
});

const SNAPS: Snapshot[] = [
	snap({ name: "fresh-install", createdAt: NOW - 5 * 86_400_000 }),
	snap({
		name: "before-upgrade",
		description: "before 13.2",
		includesMemory: true,
		parent: "fresh-install",
		current: true,
	}),
];

function renderTab(machine: MachineDetail) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<SnapshotsTab m={machine} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.list.mockResolvedValue(SNAPS);
	mocks.create.mockResolvedValue(SNAPS[0]);
	mocks.revert.mockResolvedValue({ ok: true });
	mocks.remove.mockResolvedValue({ ok: true });
	mocks.power.mockResolvedValue({ ok: true });
	mocks.features.mockResolvedValue(["machines"]);
	mocks.hostInfo.mockResolvedValue({
		hostname: "neo",
		os: "Debian",
		timeZone: "UTC",
	});
	mockViewport(true);
});

describe("name helpers", () => {
	it("the default name is lowercase date and time in the host zone", () => {
		expect(snapshotStamp(Date.UTC(2026, 9, 30, 23, 5), "Europe/Berlin")).toBe(
			"2026-10-31-0005",
		);
	});
	it("rejects bad, empty and duplicate names", () => {
		expect(snapshotNameProblem("", [])).toMatch(/name/);
		expect(snapshotNameProblem("Upper", [])).toMatch(/lowercase/);
		expect(snapshotNameProblem("a b", [])).toMatch(/lowercase/);
		expect(snapshotNameProblem("a..b", [])).toMatch(/lowercase/);
		expect(snapshotNameProblem("x", ["x"])).toMatch(/exists/);
		expect(snapshotNameProblem("2026-10-30-1315", [])).toBeNull();
	});
});

describe("Snapshots tab", () => {
	it("lists the snapshots with the now marker, the current base and memory badges", async () => {
		renderTab(detailOf(DEBIAN));
		expect(await screen.findByText("before 13.2")).toBeTruthy();
		expect(screen.getByText("You are here")).toBeTruthy();
		expect(screen.getByText("Current base")).toBeTruthy();
		expect(screen.getByText("Includes memory")).toBeTruthy();
		expect(screen.getByText("Disk only")).toBeTruthy();
		expect(screen.getByText("before 13.2")).toBeTruthy();
	});

	it("sizes render: RAM for an internal snapshot, the total for an external one, a dash when unknown", async () => {
		mocks.list.mockResolvedValue([
			snap({
				name: "with-ram",
				includesMemory: true,
				state: "running",
				memoryBytes: 2.1 * 1e9,
			}),
			snap({
				name: "ext-total",
				kind: "external",
				includesMemory: true,
				state: "running",
				sizeBytes: 3 * 1e9,
				memoryBytes: 2 * 1e9,
			}),
			snap({ name: "unknown-size" }),
		]);
		renderTab(detailOf(DEBIAN));
		await screen.findByText("with-ram");
		expect(screen.getByText("RAM 2.1 GB")).toBeTruthy();
		expect(screen.getByText("3 GB")).toBeTruthy();
		const row = screen.getByText("unknown-size").closest("li") as HTMLElement;
		expect(within(row).getByTitle("Size").textContent).toContain("–");
	});

	it("shows the empty state with a Take snapshot button", async () => {
		mocks.list.mockResolvedValue([]);
		renderTab(detailOf(DEBIAN));
		expect(await screen.findByText("No snapshots yet")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Take snapshot" })).toBeTruthy();
	});

	it("take snapshot on a running machine names the memory and calls create", async () => {
		renderTab(detailOf(DEBIAN));
		await screen.findByText("before 13.2");
		await userEvent.click(
			screen.getByRole("button", { name: "Take snapshot" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/memory is included/)).toBeTruthy();
		const name = within(dialog).getByLabelText("Name") as HTMLInputElement;
		expect(name.value).toMatch(/^\d{4}-\d{2}-\d{2}-\d{4}$/);
		await userEvent.clear(name);
		await userEvent.type(name, "my-snap");
		await userEvent.type(within(dialog).getByLabelText(/Description/), "hello");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Take snapshot" }),
		);
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "dev-debian-01",
					snapshot: "my-snap",
					description: "hello",
					memory: true,
				}),
			),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	const externalOf = (
		base: typeof DEBIAN,
		live: Partial<MachineDetail["snapshots"]["live"]> = {},
	): MachineDetail => ({
		...detailOf(base),
		snapshots: {
			strategy: "external",
			offline: { allowed: true, reason: null },
			live: {
				allowed: true,
				reason: null,
				includesMemory: true,
				memoryOptional: true,
				...live,
			},
			warnings: [
				"External snapshots do not include the UEFI variables or the TPM state.",
			],
		},
	});

	async function openTake() {
		await screen.findByText("before 13.2");
		await userEvent.click(
			screen.getByRole("button", { name: "Take snapshot" }),
		);
		return screen.findByRole("dialog");
	}

	it("external snapshot of a running machine with the feature: a memory toggle, on by default, off means disk only", async () => {
		mocks.features.mockResolvedValue(["machines", "machines.memory-snapshots"]);
		renderTab(externalOf(DEBIAN));
		const dialog = await openTake();
		const toggle = (await within(dialog).findByRole("checkbox", {
			name: /Include the memory/,
		})) as HTMLInputElement;
		expect(toggle.checked).toBe(true);
		expect(
			within(dialog).getByText(/External snapshots do not include/),
		).toBeTruthy();
		await userEvent.click(toggle);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Take snapshot" }),
		);
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith(
				expect.objectContaining({ memory: false }),
			),
		);
	});

	it("external with the toggle left on sends memory: true", async () => {
		mocks.features.mockResolvedValue(["machines", "machines.memory-snapshots"]);
		renderTab(externalOf(DEBIAN));
		const dialog = await openTake();
		await within(dialog).findByRole("checkbox", { name: /Include the memory/ });
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Take snapshot" }),
		);
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith(
				expect.objectContaining({ memory: true }),
			),
		);
	});

	it("external without the feature, or when the machine cannot save its memory: no toggle, disk only", async () => {
		renderTab(externalOf(DEBIAN));
		const dialog = await openTake();
		expect(within(dialog).queryByRole("checkbox")).toBeNull();
		expect(within(dialog).getByText(/Only the disk is saved/)).toBeTruthy();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Take snapshot" }),
		);
		await waitFor(() =>
			expect(mocks.create).toHaveBeenCalledWith(
				expect.objectContaining({ memory: false }),
			),
		);
	});

	it("internal running: no toggle, the memory is included and the text says so", async () => {
		mocks.features.mockResolvedValue(["machines", "machines.memory-snapshots"]);
		renderTab(detailOf(DEBIAN));
		const dialog = await openTake();
		expect(within(dialog).queryByRole("checkbox")).toBeNull();
		expect(within(dialog).getByText(/memory is included/)).toBeTruthy();
	});

	it("a stopped external machine: no toggle", async () => {
		mocks.features.mockResolvedValue(["machines", "machines.memory-snapshots"]);
		renderTab(externalOf(HAOS));
		const dialog = await openTake();
		expect(within(dialog).queryByRole("checkbox")).toBeNull();
		expect(within(dialog).getByText(/captures the disk only/)).toBeTruthy();
	});

	it("the default name uses the host time zone even when it arrives after the dialog opened (M-12)", async () => {
		let arrive = (_zone: string) => {};
		mocks.hostInfo.mockReturnValue(
			new Promise((resolve) => {
				arrive = (timeZone) =>
					resolve({ hostname: "neo", os: "Debian", timeZone });
			}),
		);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.UTC(2026, 9, 30, 23, 5));
		try {
			renderTab(detailOf(DEBIAN));
			await screen.findByText("before 13.2");
			await userEvent.click(
				screen.getByRole("button", { name: "Take snapshot" }),
			);
			const dialog = await screen.findByRole("dialog");
			const name = within(dialog).getByLabelText("Name") as HTMLInputElement;
			arrive("Pacific/Kiritimati");
			await waitFor(() => expect(name.value).toBe("2026-10-31-1305"));
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses a duplicate name without calling the server", async () => {
		renderTab(detailOf(DEBIAN));
		await screen.findByText("before 13.2");
		await userEvent.click(
			screen.getByRole("button", { name: "Take snapshot" }),
		);
		const dialog = await screen.findByRole("dialog");
		const name = within(dialog).getByLabelText("Name");
		await userEvent.clear(name);
		await userEvent.type(name, "fresh-install");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Take snapshot" }),
		);
		expect(
			await within(dialog).findByText("A snapshot with this name exists."),
		).toBeTruthy();
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("shows a server error in the dialog and keeps it open", async () => {
		mocks.create.mockRejectedValue(
			trpcError("Another operation is running", "CONFLICT"),
		);
		renderTab(detailOf(DEBIAN));
		await screen.findByText("before 13.2");
		await userEvent.click(
			screen.getByRole("button", { name: "Take snapshot" }),
		);
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Take snapshot" }),
		);
		expect(
			await within(dialog).findByText("Another operation is running"),
		).toBeTruthy();
	});

	it("take snapshot on a running TPM machine shows the reason and no create button", async () => {
		const machine = detailOf(WIN11);
		machine.snapshots = {
			strategy: "internal",
			offline: { allowed: true, reason: null },
			live: {
				allowed: false,
				reason: "A running machine with a TPM cannot be snapshotted live.",
				includesMemory: false,
			},
			warnings: ["BitLocker may ask for its recovery key after a roll back."],
		};
		renderTab(machine);
		await screen.findByText("before 13.2");
		await userEvent.click(
			screen.getByRole("button", { name: "Take snapshot" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/cannot be snapshotted live/)).toBeTruthy();
		expect(within(dialog).getByText(/BitLocker/)).toBeTruthy();
		expect(
			within(dialog).queryByRole("button", { name: "Take snapshot" }),
		).toBeNull();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Shut down" }),
		);
		expect(mocks.power).toHaveBeenCalledWith(
			expect.objectContaining({ name: "win11-desktop", action: "shutdown" }),
		);
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("a stopped machine says the snapshot captures the disk only", async () => {
		renderTab(detailOf(HAOS));
		await screen.findByText("before 13.2");
		expect(screen.getByText(/capture the disk only/)).toBeTruthy();
	});

	it("roll back with safety calls revert with safetySnapshot", async () => {
		renderTab(detailOf(DEBIAN));
		await screen.findByText("before 13.2");
		const row = screen
			.getByRole("button", { name: "Delete snapshot fresh-install" })
			.closest("li") as HTMLElement;
		await userEvent.click(
			within(row).getByRole("button", { name: /Roll back/ }),
		);
		const dialog = await screen.findByRole("dialog");
		const safety = within(dialog).getByLabelText(
			/safety snapshot/,
		) as HTMLInputElement;
		expect(safety.checked).toBe(true);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Roll back" }),
		);
		await waitFor(() =>
			expect(mocks.revert).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "dev-debian-01",
					snapshot: "fresh-install",
					safetySnapshot: expect.stringMatching(/^before-rollback-\d{4}$/),
				}),
			),
		);
	});

	it("roll back without safety sends no safetySnapshot", async () => {
		renderTab(detailOf(DEBIAN));
		await screen.findByText("before 13.2");
		const row = screen
			.getByRole("button", { name: "Delete snapshot fresh-install" })
			.closest("li") as HTMLElement;
		await userEvent.click(
			within(row).getByRole("button", { name: /Roll back/ }),
		);
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(within(dialog).getByLabelText(/safety snapshot/));
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Roll back" }),
		);
		await waitFor(() => expect(mocks.revert).toHaveBeenCalled());
		expect(mocks.revert.mock.calls[0]?.[0]).not.toHaveProperty(
			"safetySnapshot",
		);
	});

	it("delete snapshot confirms", async () => {
		renderTab(detailOf(DEBIAN));
		await screen.findByText("before 13.2");
		await userEvent.click(
			screen.getByRole("button", { name: "Delete snapshot fresh-install" }),
		);
		expect(mocks.remove).not.toHaveBeenCalled();
		await userEvent.click(
			await screen.findByRole("button", { name: "Delete snapshot" }),
		);
		await waitFor(() =>
			expect(mocks.remove).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "dev-debian-01",
					snapshot: "fresh-install",
				}),
			),
		);
	});

	it("disables the actions while an operation runs", async () => {
		renderTab({ ...detailOf(DEBIAN), busy: { op: "snapshot", since: NOW } });
		await screen.findByText("before 13.2");
		expect(
			(
				screen.getByRole("button", {
					name: "Take snapshot",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("has no accessibility violations", async () => {
		const { container } = renderTab(detailOf(DEBIAN));
		await screen.findByText("before 13.2");
		const results = await axe(container);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});
