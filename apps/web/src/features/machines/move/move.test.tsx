import type {
	AttentionItem,
	JobView,
	MoveCheckResult,
	OriginalView,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import { MachinesPage } from "../MachinesPage";
import { CAPACITY, DEBIAN, HAOS, machine } from "../test-fixtures";

/** Moving a machine to the other box, going back, and the kept original, from the machines list. */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	features: vi.fn(),
	boxes: vi.fn(),
	originals: vi.fn(),
	onlyOnCopy: vi.fn(),
	moveCheck: vi.fn(),
	move: vi.fn(),
	moveBack: vi.fn(),
	originalDelete: vi.fn(),
	jobs: vi.fn(),
	cancel: vi.fn(),
	watchJob: vi.fn(),
	attention: vi.fn(),
	confirm: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			capacity: { query: async () => CAPACITY },
			power: { mutate: vi.fn() },
			statsLive: { subscribe: () => ({ unsubscribe: () => {} }) },
			webAddress: { list: { query: async () => [] } },
			originals: { query: mocks.originals },
			originalOnlyOnCopy: { query: mocks.onlyOnCopy },
			moveCheck: { query: mocks.moveCheck },
			move: { mutate: mocks.move },
			moveBack: { mutate: mocks.moveBack },
			originalDelete: { mutate: mocks.originalDelete },
		},
		boxes: {
			list: { query: mocks.boxes },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			wake: { mutate: vi.fn() },
		},
		jobs: {
			list: { query: mocks.jobs },
			cancel: { mutate: mocks.cancel },
			watch: { subscribe: mocks.watchJob },
		},
		attention: {
			list: { query: mocks.attention },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		auth: {
			confirm: { mutate: mocks.confirm },
			status: { query: async () => ({}) },
		},
		totp: {
			status: {
				query: async () => ({ enabled: false, recoveryCodesRemaining: 0 }),
			},
		},
		features: { list: { query: mocks.features } },
		iso: { list: { query: async () => [] } },
	},
}));

const UUID = DEBIAN.id;
const debian = machine({ ...DEBIAN, box: "local" });
const haos = machine({ ...HAOS, box: SECOND.id });
const moved = machine({ ...DEBIAN, box: SECOND.id });

const original = (over: Partial<OriginalView> = {}): OriginalView => ({
	uuid: UUID,
	name: DEBIAN.name,
	fromBox: "local",
	toBox: SECOND.id,
	state: "kept",
	movedAt: Date.UTC(2026, 11, 22, 9),
	bytes: 100e9,
	volumes: [{ pool: "neo-vms", volume: "dev-disk0.qcow2", bytes: 100e9 }],
	canGoBack: true,
	canDelete: true,
	...over,
});

const CHECKS: MoveCheckResult = {
	checks: [
		{
			id: "boxes",
			ok: true,
			text: "neo-host and box-2 are online and run the same release",
			fix: null,
			warning: false,
		},
		{
			id: "cpu",
			ok: true,
			text: "box-2's processor lacks 2 features of the processor the machine ran on",
			fix: null,
			warning: true,
		},
	],
	copyBytes: 100e9,
	estimateSeconds: 1800,
	bytesPerSecond: 112e6,
};

const REFUSED: MoveCheckResult = {
	...CHECKS,
	checks: [
		...CHECKS.checks,
		{
			id: "snapshots",
			ok: false,
			text: "The machine has 2 snapshots, which belong to its disks on this box",
			fix: "Delete the snapshots in the machine's Snapshots tab, and try again",
			warning: false,
		},
	],
};

const jobView = (over: Partial<JobView> = {}): JobView => ({
	id: "job-move-1",
	kind: "machine.move",
	state: "running",
	progress: 46,
	message: "Copying dev-disk0.qcow2: 46 GB of 100 GB, 107 MB/s",
	steps: [
		{ label: "Shut down", state: "done" },
		{ label: "Back up", state: "done" },
		{ label: "Copy the disks", state: "running" },
		{ label: "UEFI and TPM state", state: "pending" },
		{ label: "Switch over", state: "pending" },
		{ label: "Start", state: "pending" },
	],
	target: DEBIAN.name,
	createdAt: 0,
	updatedAt: 31 * 60_000,
	result: null,
	...over,
});

let push: (view: JobView) => void = () => {};

function renderPage() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<MachinesPage />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/machines"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}

const user = () => userEvent.setup();

async function openMove(name = DEBIAN.name) {
	const u = user();
	await u.click(
		await screen.findByRole("button", { name: `Actions for ${name}` }),
	);
	await u.click(
		await screen.findByRole("menuitem", { name: "Move to box-2…" }),
	);
	const dialog = await screen.findByRole("dialog", {
		name: `Move ${name} to box-2`,
	});
	return { u, dialog };
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.list.mockResolvedValue([debian, haos]);
	mocks.features.mockResolvedValue(["machines", "settings"]);
	mocks.boxes.mockResolvedValue([LOCAL, SECOND]);
	mocks.originals.mockResolvedValue([]);
	mocks.onlyOnCopy.mockResolvedValue({ kinds: [] });
	mocks.moveCheck.mockResolvedValue(CHECKS);
	mocks.move.mockResolvedValue({ jobId: "job-move-1" });
	mocks.moveBack.mockResolvedValue({ jobId: "job-back-1" });
	mocks.originalDelete.mockResolvedValue(undefined);
	mocks.jobs.mockResolvedValue([]);
	mocks.cancel.mockResolvedValue(undefined);
	mocks.attention.mockResolvedValue([]);
	mocks.watchJob.mockImplementation(
		(_: unknown, observer: { onData: (v: JobView) => void }) => {
			push = (view) => act(() => observer.onData(view));
			return { unsubscribe: () => {} };
		},
	);
	mockViewport(true);
});

describe("Move to another box", () => {
	it("is offered only with a second box", async () => {
		mocks.boxes.mockResolvedValue([LOCAL]);
		renderPage();
		await user().click(
			await screen.findByRole("button", {
				name: `Actions for ${DEBIAN.name}`,
			}),
		);
		await screen.findByRole("menu");
		expect(screen.queryByRole("menuitem", { name: /Move to/ })).toBeNull();
		expect(mocks.originals).not.toHaveBeenCalled();
	});

	it("shows what was checked, in the server's words, and how long it takes", async () => {
		renderPage();
		const { u, dialog } = await openMove();
		const checks = await within(dialog).findByRole("list", { name: "Checks" });
		expect(within(checks).getByText("Note:")).toBeTruthy();
		// what passed is one line that opens: the backup and the time off are not pushed out of the dialog
		const passed = within(checks).getByRole("button", {
			name: "All 2 checks passed",
		});
		expect(passed.getAttribute("aria-expanded")).toBe("false");
		const list = { name: "Passed checks" };
		expect(within(checks).queryByRole("list", list)).toBeNull();
		await u.click(passed);
		expect(passed.getAttribute("aria-expanded")).toBe("true");
		const opened = within(checks).getByRole("list", list);
		expect(opened.textContent).toContain("are online and run the same release");
		expect(within(opened).getByText("Passed:")).toBeTruthy();
		expect(
			within(dialog).getByText(
				`${DEBIAN.name} will be off for about 30 minutes`,
			),
		).toBeTruthy();
		expect(within(dialog).getByText(/until you delete it/)).toBeTruthy();
		expect(mocks.moveCheck).toHaveBeenCalledWith({
			name: DEBIAN.name,
			to: SECOND.id,
			backup: true,
		});
	});

	it("is axe clean", async () => {
		renderPage();
		const { dialog } = await openMove();
		await within(dialog).findByRole("list", { name: "Checks" });
		expect((await axe(dialog)).violations).toEqual([]);
	});

	it("a refused check says what to change and holds the button", async () => {
		mocks.moveCheck.mockResolvedValue(REFUSED);
		renderPage();
		const { u, dialog } = await openMove();
		const checks = await within(dialog).findByRole("list", { name: "Checks" });
		expect(checks.textContent).toContain("Delete the snapshots in the machine");
		expect(within(dialog).getByText("Refused:")).toBeTruthy();
		expect(within(dialog).getByText("It cannot move yet.")).toBeTruthy();
		expect(within(dialog).getByText(/Nothing was stopped/)).toBeTruthy();
		// the refusal comes first, then the note; what passed is folded
		const rows = checks.querySelectorAll(":scope > li");
		expect(rows[0]?.textContent).toContain("The machine has 2 snapshots");
		expect(rows[1]?.textContent).toContain("processor lacks 2 features");
		expect(
			within(checks).getByRole("button", { name: "2 of 3 checks passed" }),
		).toBeTruthy();
		const go = within(dialog).getByRole("button", {
			name: `Move ${DEBIAN.name}`,
		});
		expect(go.getAttribute("aria-disabled")).toBe("true");
		await u.click(go);
		expect(mocks.move).not.toHaveBeenCalled();
	});

	it("the backup can be left out, and the checks follow", async () => {
		renderPage();
		const { u, dialog } = await openMove();
		await within(dialog).findByRole("list", { name: "Checks" });
		const backup = within(dialog).getByRole("checkbox", {
			name: new RegExp(`Back up ${DEBIAN.name} first`),
		});
		await u.click(backup);
		await waitFor(() =>
			expect(mocks.moveCheck).toHaveBeenLastCalledWith({
				name: DEBIAN.name,
				to: SECOND.id,
				backup: false,
			}),
		);
		const go = within(dialog).getByRole("button", {
			name: `Move ${DEBIAN.name}`,
		});
		await waitFor(() => expect(go.getAttribute("aria-disabled")).toBeNull());
		// the box stays where the keyboard is: it is not taken away while the checks are read again
		expect(backup.isConnected).toBe(true);
		expect(document.activeElement).toBe(backup);
		await u.click(go);
		expect(mocks.move).toHaveBeenCalledWith(
			expect.objectContaining({ to: SECOND.id, backup: false }),
		);
	});

	it("follows the job, and a move can be cancelled before the switch over", async () => {
		renderPage();
		const { u, dialog } = await openMove();
		await within(dialog).findByRole("list", { name: "Checks" });
		await u.click(
			within(dialog).getByRole("button", { name: `Move ${DEBIAN.name}` }),
		);
		await waitFor(() => expect(mocks.watchJob).toHaveBeenCalled());
		push(jobView());
		const steps = await within(dialog).findByRole("list", { name: "Progress" });
		expect(steps.textContent).toContain("Copy the disks");
		expect(steps.textContent).toContain("46 GB of 100 GB");
		expect(within(dialog).getByRole("progressbar")).toBeTruthy();
		expect(within(dialog).getByRole("status").textContent).toContain(
			"Copy the disks",
		);
		await u.click(within(dialog).getByRole("button", { name: "Cancel move" }));
		expect(mocks.cancel).toHaveBeenCalledWith({ id: "job-move-1" });

		push(
			jobView({
				steps: jobView().steps.map((s) =>
					s.label === "Switch over" ? { ...s, state: "running" } : s,
				),
			}),
		);
		expect(
			within(dialog).queryByRole("button", { name: "Cancel move" }),
		).toBeNull();
	});

	it("says where the machine is after a move that did not finish, with the server's reason", async () => {
		renderPage();
		const { u, dialog } = await openMove();
		await within(dialog).findByRole("list", { name: "Checks" });
		await u.click(
			within(dialog).getByRole("button", { name: `Move ${DEBIAN.name}` }),
		);
		await waitFor(() => expect(mocks.watchJob).toHaveBeenCalled());
		push(
			jobView({
				state: "failed",
				message: "The copy is not the same as the original (checksum)",
			}),
		);
		expect(
			await within(dialog).findByText(
				`${DEBIAN.name} is running again on neo-host`,
			),
		).toBeTruthy();
		expect(within(dialog).getByText(/\(checksum\)/)).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Try again" }),
		).toBeTruthy();
	});

	it("a move that is done says so and offers to go back", async () => {
		renderPage();
		const { u, dialog } = await openMove();
		await within(dialog).findByRole("list", { name: "Checks" });
		await u.click(
			within(dialog).getByRole("button", { name: `Move ${DEBIAN.name}` }),
		);
		await waitFor(() => expect(mocks.watchJob).toHaveBeenCalled());
		mocks.list.mockResolvedValue([moved, haos]);
		mocks.originals.mockResolvedValue([original()]);
		push(
			jobView({
				state: "succeeded",
				progress: 100,
				steps: jobView().steps.map((s) => ({ ...s, state: "done" })),
				result: { started: true, address: DEBIAN.ip },
			}),
		);
		expect(
			await screen.findByRole("dialog", {
				name: `${DEBIAN.name} now runs on box-2`,
			}),
		).toBeTruthy();
		const done = screen.getByRole("dialog");
		expect(done.textContent).toContain("100 GB in 31 minutes");
		expect(done.textContent).toContain(`${DEBIAN.ip}, unchanged`);
		expect(done.textContent).toContain("Taken before the move");
		expect(
			within(done).getByRole("button", { name: "Go back to neo-host" }),
		).toBeTruthy();
	});
});

describe("a kept original", () => {
	beforeEach(() => {
		mocks.list.mockResolvedValue([moved, haos]);
		mocks.originals.mockResolvedValue([original()]);
	});

	const openOriginal = async (item: string) => {
		const u = user();
		await u.click(
			await screen.findByRole("button", {
				name: `Actions for the original of ${DEBIAN.name}`,
			}),
		);
		await u.click(await screen.findByRole("menuitem", { name: item }));
		return { u, dialog: await screen.findByRole("dialog") };
	};

	it("is a row of its own that says where the machine went", async () => {
		renderPage();
		expect(await screen.findByText("Moved to box-2")).toBeTruthy();
		// a short line in the cell; the whole sentence as its tooltip and for a screen reader
		expect(screen.getByText("Original, kept off")).toBeTruthy();
		const full = screen.getByText(
			"Original, kept switched off. It cannot be started.",
		);
		expect(full.classList.contains("sr-only")).toBe(true);
		expect(full.closest("[title]")?.getAttribute("title")).toBe(
			full.textContent,
		);
		expect(screen.getByText(/1 original kept/)).toBeTruthy();
	});

	it("going back says what is lost before anything happens, and shows a refusal in the server's words", async () => {
		mocks.moveBack.mockRejectedValue(
			new Error("The copy holds the only UEFI files of this machine"),
		);
		renderPage();
		const { u, dialog } = await openOriginal("Go back to neo-host…");
		expect(dialog.textContent).toContain(
			"Everything written since the move is lost",
		);
		expect(mocks.moveBack).not.toHaveBeenCalled();
		await u.click(
			within(dialog).getByRole("button", {
				name: "Delete the copy and go back",
			}),
		);
		expect(mocks.moveBack).toHaveBeenCalledWith(
			expect.objectContaining({ name: DEBIAN.name }),
		);
		expect(
			await within(dialog).findByText(/holds the only UEFI files/),
		).toBeTruthy();
	});

	it("going back says when only the copy has the TPM state, and that neod keeps it", async () => {
		mocks.onlyOnCopy.mockResolvedValue({ kinds: ["tpm"], unsure: [] });
		renderPage();
		const { dialog } = await openOriginal("Go back to neo-host…");
		const said = await within(dialog).findByText(/may not have/);
		expect(said.textContent).toContain(
			`${SECOND.name} has TPM state of ${DEBIAN.name} that neo-host may not have`,
		);
		expect(said.textContent).toContain(
			`it stays on ${SECOND.name}, and neod says where when ${DEBIAN.name} is back`,
		);
		expect(mocks.onlyOnCopy).toHaveBeenCalledWith({ uuid: UUID, back: true });
	});

	const goButton = (dialog: HTMLElement) =>
		within(dialog).getByRole("button", { name: "Delete the copy and go back" });

	it("going back that would be refused says why at once, promises nothing, and cannot be asked for", async () => {
		const why = `${DEBIAN.name} cannot go back: neo-host no longer has the TPM state of ${DEBIAN.name} that was moved. Nothing was deleted, it stays on box-2`;
		mocks.onlyOnCopy.mockResolvedValue({
			kinds: ["tpm"],
			unsure: [],
			noWayBack: why,
		});
		renderPage();
		const { u, dialog } = await openOriginal("Go back to neo-host…");
		expect(await within(dialog).findByText(why)).toBeTruthy();
		expect(dialog.textContent).not.toContain("may not have");
		await u.click(goButton(dialog));
		expect(mocks.moveBack).not.toHaveBeenCalled();
	});

	it("the button waits until neod has looked", async () => {
		let answer: (value: unknown) => void = () => {};
		mocks.onlyOnCopy.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		renderPage();
		const { u, dialog } = await openOriginal("Go back to neo-host…");
		await u.click(goButton(dialog));
		expect(mocks.moveBack).not.toHaveBeenCalled();
		expect(dialog.textContent).toContain("neod is still looking at");
		act(() => answer({ kinds: [], unsure: [], noWayBack: null }));
		await waitFor(() =>
			expect(dialog.textContent).not.toContain("neod is still looking at"),
		);
		await u.click(goButton(dialog));
		expect(mocks.moveBack).toHaveBeenCalled();
	});

	it("a look that fails is said, and going back can still be asked for", async () => {
		mocks.onlyOnCopy.mockRejectedValue(new Error("box away"));
		renderPage();
		const { u, dialog } = await openOriginal("Go back to neo-host…");
		await within(dialog).findByText(/neod could not look whether neo-host/);
		await u.click(goButton(dialog));
		expect(mocks.moveBack).toHaveBeenCalled();
	});

	it.each([
		[
			{ started: true, kept: "/var/lib/libvirt/neo-firmware/1234" },
			"neod keeps its UEFI and TPM files on box-2, in /var/lib/libvirt/neo-firmware/1234.",
		],
		[
			{ started: true, stay: true },
			"Its UEFI and TPM files were not deleted: they stay on box-2 where they were.",
		],
	])("says at the end where the older files are: %o", async (result, text) => {
		renderPage();
		const { u, dialog } = await openOriginal("Go back to neo-host…");
		await u.click(goButton(dialog));
		await waitFor(() => expect(mocks.watchJob).toHaveBeenCalled());
		push(
			jobView({
				id: "job-back-1",
				kind: "machine.moveback",
				state: "succeeded",
				result,
			}),
		);
		await within(dialog).findByText(/is starting on neo-host/);
		expect(dialog.textContent).toContain(text);
	});

	it("is deleted only after a question that says it cannot be undone", async () => {
		renderPage();
		const { u, dialog } = await openOriginal("Delete the original…");
		expect(dialog.textContent).toContain("cannot be undone");
		expect(dialog.textContent).toContain("dev-disk0.qcow2");
		expect(mocks.originalDelete).not.toHaveBeenCalled();
		await u.click(
			within(dialog).getByRole("button", { name: "Delete the original" }),
		);
		expect(mocks.originalDelete).toHaveBeenCalledWith(
			expect.objectContaining({ uuid: UUID }),
		);
	});
});

describe("a move that was interrupted", () => {
	const item: AttentionItem = {
		id: `machine-move:${UUID}`,
		level: "warn",
		title: `The move of ${DEBIAN.name} is not finished`,
		detail: "A box is away. neod finishes the move when both boxes answer.",
		href: "/machines",
		action: "settle-move",
	};

	it("is a banner with the server's text and the button that settles it", async () => {
		const user = userEvent.setup();
		mocks.attention.mockResolvedValue([item]);
		renderPage();
		expect(await screen.findByText(item.title)).toBeTruthy();
		expect(screen.getByText(item.detail)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Settle this move…" }));
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});

	it("is an error for a machine that runs and is defined twice", async () => {
		mocks.attention.mockResolvedValue([{ ...item, level: "error" }]);
		renderPage();
		const banner = (await screen.findByText(item.title)).closest(".banner");
		expect(banner?.className).toMatch(/banner-error/);
	});
});

describe("after neod was restarted in the middle", () => {
	const stopped = machine({ ...DEBIAN, box: "local", state: "stopped" });

	async function startedMove() {
		renderPage();
		const { u, dialog } = await openMove();
		await within(dialog).findByRole("list", { name: "Checks" });
		await u.click(
			within(dialog).getByRole("button", { name: `Move ${DEBIAN.name}` }),
		);
		await waitFor(() => expect(mocks.watchJob).toHaveBeenCalled());
		return { u, dialog };
	}
	const interrupted = () =>
		push(jobView({ state: "interrupted", message: "neod restarted" }));

	it("a machine that ran and was taken back is said to be off, with Start, never that nothing changed", async () => {
		const { u, dialog } = await startedMove();
		mocks.list.mockResolvedValue([stopped, haos]);
		interrupted();
		expect(
			await within(dialog).findByText(
				`${DEBIAN.name} is on neo-host, switched off`,
			),
		).toBeTruthy();
		expect(dialog.textContent).toContain("It ran before.");
		expect(dialog.textContent).not.toContain("Nothing changed");
		expect(dialog.textContent).not.toContain("did not finish");
		expect(
			within(dialog).getByRole("button", { name: `Start ${DEBIAN.name}` }),
		).toBeTruthy();
		// the next try says what is so now
		await u.click(within(dialog).getByRole("button", { name: "Try again" }));
		expect(
			await within(dialog).findByText("It is off and stays off on box-2."),
		).toBeTruthy();
	});

	it("a move that was finished all the same says where the machine is", async () => {
		const { dialog } = await startedMove();
		mocks.list.mockResolvedValue([moved, haos]);
		mocks.originals.mockResolvedValue([original()]);
		interrupted();
		expect(
			await screen.findByRole("dialog", { name: `${DEBIAN.name} is on box-2` }),
		).toBeTruthy();
		expect(screen.getByRole("dialog").textContent).toContain(
			"neod was restarted while it moved.",
		);
		expect(screen.getByRole("dialog").textContent).not.toContain(
			"did not finish",
		);
		expect(dialog).toBeTruthy();
	});

	it("while neod is still at it, it is not said which way it goes", async () => {
		const { dialog } = await startedMove();
		mocks.originals.mockResolvedValue([original({ state: "moving" })]);
		interrupted();
		expect(
			await within(dialog).findByText(/finishing the move or taking it back/),
		).toBeTruthy();
		expect(dialog.textContent).not.toContain("still taking it back");
		expect(
			within(dialog).queryByRole("button", { name: "Try again" }),
		).toBeNull();
	});

	it("a going back that was finished all the same says the machine is back", async () => {
		mocks.list.mockResolvedValue([moved, haos]);
		mocks.originals.mockResolvedValue([original()]);
		renderPage();
		const u = user();
		await u.click(
			await screen.findByRole("button", {
				name: `Actions for the original of ${DEBIAN.name}`,
			}),
		);
		await u.click(
			await screen.findByRole("menuitem", { name: "Go back to neo-host…" }),
		);
		await u.click(
			await screen.findByRole("button", {
				name: "Delete the copy and go back",
			}),
		);
		await waitFor(() => expect(mocks.watchJob).toHaveBeenCalled());
		mocks.list.mockResolvedValue([stopped, haos]);
		mocks.originals.mockResolvedValue([]);
		push(
			jobView({
				id: "job-back-1",
				kind: "machine.moveback",
				state: "interrupted",
				message: "neod restarted",
				steps: [],
			}),
		);
		expect(
			await screen.findByRole("dialog", {
				name: `${DEBIAN.name} is on neo-host again`,
			}),
		).toBeTruthy();
		const dialog = screen.getByRole("dialog");
		expect(dialog.textContent).not.toContain("did not go back");
		expect(
			within(dialog).getByRole("button", { name: `Start ${DEBIAN.name}` }),
		).toBeTruthy();
	});
});

describe("what the dialogs say about the states of a move", () => {
	const PROGRESS = { name: "Progress" };
	const offCopy = machine({ ...DEBIAN, box: SECOND.id, state: "stopped" });
	const notStarted = `${DEBIAN.name} was moved but did not start on box-2: boom. The original is kept: you can go back`;

	async function startedMove() {
		renderPage();
		const { u, dialog } = await openMove();
		await within(dialog).findByRole("list", { name: "Checks" });
		await u.click(
			within(dialog).getByRole("button", { name: `Move ${DEBIAN.name}` }),
		);
		await waitFor(() => expect(mocks.watchJob).toHaveBeenCalled());
		return { u, dialog };
	}
	const succeeded = (result: Record<string, unknown>) =>
		push(
			jobView({
				state: "succeeded",
				message: "",
				steps: jobView().steps.map((s) => ({ ...s, state: "done" as const })),
				result,
			}),
		);
	const announced = (title: string) =>
		waitFor(() =>
			expect(screen.getAllByRole("status").map((s) => s.textContent)).toContain(
				title,
			),
		);

	it("a cancelled move that is not taken back yet says so", async () => {
		const { dialog } = await startedMove();
		mocks.originals.mockResolvedValue([original({ state: "undoing" })]);
		push(jobView({ state: "cancelled", message: "Cancelled" }));
		expect(
			await within(dialog).findByText("neod is still taking it back"),
		).toBeTruthy();
		expect(dialog.textContent).not.toContain("Nothing changed");
	});

	it("a machine that did not start is said so, and its last step is not ticked", async () => {
		const { dialog } = await startedMove();
		mocks.list.mockResolvedValue([offCopy, haos]);
		mocks.originals.mockResolvedValue([original()]);
		succeeded({ started: false, warnings: [notStarted] });
		const title = `${DEBIAN.name} did not start on box-2`;
		expect(await screen.findByRole("dialog", { name: title })).toBeTruthy();
		expect(
			within(within(dialog).getByRole("list", PROGRESS)).getByText("Failed:"),
		).toBeTruthy();
		await announced(title);
	});

	it("once it runs after all, the warning that it did not start is gone", async () => {
		await startedMove();
		mocks.list.mockResolvedValue([moved, haos]);
		mocks.originals.mockResolvedValue([original()]);
		succeeded({ started: false, warnings: [notStarted] });
		const dialog = await screen.findByRole("dialog", {
			name: `${DEBIAN.name} now runs on box-2`,
		});
		expect(dialog.textContent).not.toContain("did not start");
	});

	it("a machine that was off has no Start step", async () => {
		mocks.list.mockResolvedValue([
			machine({ ...debian, state: "stopped" }),
			haos,
		]);
		const { dialog } = await startedMove();
		mocks.list.mockResolvedValue([offCopy, haos]);
		mocks.originals.mockResolvedValue([original()]);
		succeeded({ started: false });
		expect(
			await screen.findByRole("dialog", {
				name: `${DEBIAN.name} is now on box-2`,
			}),
		).toBeTruthy();
		await waitFor(() =>
			expect(
				within(dialog).getByRole("list", PROGRESS).textContent,
			).not.toContain("Start"),
		);
	});

	it("an original whose copy is gone cannot be deleted, and going back deletes nothing", async () => {
		mocks.list.mockResolvedValue([haos]);
		mocks.originals.mockResolvedValue([original()]);
		renderPage();
		const u = user();
		const actions = await screen.findByRole("button", {
			name: `Actions for the original of ${DEBIAN.name}`,
		});
		await u.click(actions);
		const remove = await screen.findByRole("menuitem", {
			name: "Delete the original…",
		});
		expect(remove.getAttribute("aria-disabled") ?? remove.outerHTML).toMatch(
			/true|disabled/,
		);
		expect(
			screen.getByText(`Not on box-2 any more: this is the only copy`),
		).toBeTruthy();
		await u.click(
			screen.getByRole("menuitem", { name: "Go back to neo-host…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("is not on box-2 any more");
		expect(dialog.textContent).not.toContain("deletes the copy");
		expect(
			within(dialog).getByRole("button", { name: "Bring the original back" }),
		).toBeTruthy();
	});

	it.each([
		["gone, its disk is left and was written", true, true],
		["gone, its disk is left as it was", true, false],
		["there and was written", false, true],
		["there, and nothing says that it was written", false, false],
	])(
		"the dialog of going back says what is deleted: the copy is %s",
		async (_what, gone, written) => {
			mocks.list.mockResolvedValue(
				gone ? [haos] : [machine({ ...DEBIAN, box: SECOND.id }), haos],
			);
			mocks.originals.mockResolvedValue([original()]);
			mocks.onlyOnCopy.mockResolvedValue({
				kinds: [],
				disks: ["left-disk0.qcow2"],
				written,
			});
			renderPage();
			const u = user();
			await u.click(
				await screen.findByRole("button", {
					name: `Actions for the original of ${DEBIAN.name}`,
				}),
			);
			await u.click(
				await screen.findByRole("menuitem", { name: "Go back to neo-host…" }),
			);
			const dialog = await screen.findByRole("dialog");
			await waitFor(() => expect(mocks.onlyOnCopy).toHaveBeenCalled());
			if (gone)
				await within(dialog).findByText(
					written
						? /It also deletes what is left of the copy on box-2, which was written since the move: left-disk0\.qcow2\. To keep it, use "Settle this move" on Home instead\./
						: /It also deletes what is left of the copy on box-2: left-disk0\.qcow2\. To keep it/,
				);
			else if (written)
				await within(dialog).findByText(
					/The copy was written to since the move\./,
				);
			else expect(dialog.textContent).not.toMatch(/written to since/);
		},
	);

	it("a copy that was renamed outside the panel is still the copy that going back deletes", async () => {
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: SECOND.id, name: "renamed-by-hand" }),
			haos,
		]);
		mocks.originals.mockResolvedValue([original()]);
		renderPage();
		const u = user();
		await u.click(
			await screen.findByRole("button", {
				name: `Actions for the original of ${DEBIAN.name}`,
			}),
		);
		await u.click(
			await screen.findByRole("menuitem", { name: "Go back to neo-host…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).not.toContain("is not on box-2 any more");
		expect(
			within(dialog).getByRole("button", {
				name: "Delete the copy and go back",
			}),
		).toBeTruthy();
	});

	it("an original cannot be worked on while a box is away", async () => {
		mocks.boxes.mockResolvedValue([
			LOCAL,
			{ ...SECOND, link: "offline" as const },
		]);
		mocks.list.mockResolvedValue([{ ...moved, offline: true }, haos]);
		mocks.originals.mockResolvedValue([original()]);
		renderPage();
		const actions = await screen.findByRole("button", {
			name: `Actions for the original of ${DEBIAN.name}`,
		});
		await waitFor(() =>
			expect(actions.getAttribute("aria-disabled")).toBe("true"),
		);
	});

	it("offers no progress of a way back before it is known where it goes", async () => {
		mocks.originals.mockReturnValue(new Promise(() => {}));
		mocks.jobs.mockResolvedValue([
			jobView({ id: "job-back-1", kind: "machine.moveback" }),
		]);
		renderPage();
		expect(
			await screen.findByText(`${DEBIAN.name} is going back to the other box`),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Show progress" })).toBeNull();
	});
});
