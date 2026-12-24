import type { MachineDetail, OriginalView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { initialDraft } from "@/features/backups/restore/model";
import { RestoreSheet } from "@/features/backups/restore/RestoreSheet";
import { ConfirmStep } from "@/features/backups/restore/steps/ConfirmStep";
import type { RestoreContext } from "@/features/backups/restore/types";
import { item, point } from "@/features/backups/test-fixtures";
import { volumePlacesKey } from "@/features/docker/queries";
import { DeleteDialog } from "@/features/machines/detail/DeleteDialog";
import { DEBIAN, detailOf, machine } from "@/features/machines/test-fixtures";

/** Before the copy of a moved machine is deleted or restored over: the only TPM state it may hold. */

const mocks = vi.hoisted(() => ({
	originals: vi.fn(),
	onlyOnCopy: vi.fn(),
	remove: vi.fn(),
	power: vi.fn(),
	get: vi.fn(),
	restore: vi.fn(),
	job: null as unknown,
	added: [] as { id: string; name: string }[],
	multi: true,
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			originals: { query: mocks.originals },
			originalOnlyOnCopy: { query: mocks.onlyOnCopy },
			delete: { mutate: mocks.remove },
			power: { mutate: mocks.power },
			get: { query: mocks.get },
		},
	},
}));
vi.mock("@/features/machines/useMachineBoxes", () => ({
	useMachineBoxes: () => ({
		multi: mocks.multi,
		boxes: [],
		byId: new Map(mocks.multi ? [["local", { name: "neo-host" }]] : []),
	}),
}));
// What the restore sheet reads beside the machine: one backup, no job, this server only.
vi.mock("@/features/backups/queries", () => ({
	BACKUPS_KEY: ["backups"],
	refreshBackups: async () => {},
	usePoints: () => ({ data: [point()], isPending: false, isError: false }),
	useItemConfig: () => ({ data: undefined }),
	useItemActions: () => ({
		restore: { mutateAsync: mocks.restore, isPending: false },
	}),
	useRestoreChain: () => ({ data: undefined, isError: false }),
	useChanges: () => ({ data: undefined, isPending: true, isError: false }),
}));
vi.mock("@/features/backups/shell/BackupsFrame", () => ({
	useBackupBlocker: () => null,
}));
vi.mock("@/lib/use-watch-job", () => ({
	useWatchJob: () => ({ job: mocks.job }),
	isJobFinal: () => false,
}));
vi.mock("@/features/settings/boxes/queries", () => ({
	useBoxes: () => ({ data: undefined }),
	addedBoxes: () => mocks.added,
}));
// the result of a restore links to the machine; there is no router here
vi.mock("@/components/shell/nav", async (original) => ({
	...(await original<typeof import("@/components/shell/nav")>()),
	NavLink: (props: { href: string; children?: ReactNode }) => (
		<a href={props.href}>{props.children}</a>
	),
}));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => null }));
vi.mock("@/lib/features", () => ({ useFeatures: () => [] }));

const BOX = "box-00000b02";
const copy = machine({
	...DEBIAN,
	box: BOX,
	state: "stopped",
	tpm: true,
	firmware: "uefi",
});
const original = (over: Partial<OriginalView> = {}): OriginalView => ({
	uuid: DEBIAN.id,
	name: DEBIAN.name,
	fromBox: "local",
	toBox: BOX,
	state: "kept",
	movedAt: 0,
	bytes: 1,
	volumes: [],
	canGoBack: true,
	canDelete: true,
	...over,
});
const never = () => new Promise<never>(() => {});
const LOOKING = "neod is still looking whether this is the only copy";

const show = (
	dialog: ReactNode,
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) =>
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>{dialog}</ToastProvider>
		</QueryClientProvider>,
	);
const deleteDialog = (over: Partial<MachineDetail> = {}) =>
	show(
		<DeleteDialog
			machine={{ ...detailOf(copy), ...over }}
			onClose={() => {}}
			onDeleted={() => {}}
		/>,
	);
const restoreOver = (
	facts: Partial<NonNullable<RestoreContext["machine"]>> = {},
	firmware = true,
) => {
	const vm = item({ kind: "machine", name: DEBIAN.name, group: "machines" });
	const ctx: RestoreContext = {
		points: [point()],
		pointsPending: false,
		pointsError: null,
		config: undefined,
		machine: {
			id: DEBIAN.id,
			name: DEBIAN.name,
			box: BOX,
			state: "stopped",
			snapshotCount: 0,
			tpm: true,
			firmware: "uefi",
			...facts,
		},
		blocker: null,
		overBlock: null,
		pools: ["neo-vms"],
		boxes: [],
		zone: "Europe/Berlin",
		paths: [],
	};
	return show(
		<ConfirmStep
			item={vm}
			draft={{ ...initialDraft(vm), vm: "over", firmware }}
			update={() => {}}
			ctx={ctx}
		/>,
	);
};

// A restore over the copy does not lose anything: neod keeps what it replaces. Only a delete does.
const restored = (its: string, ones: string) =>
	`If you restore over this copy, ${its} replaced by the backup's. neod keeps ${ones} it has now on its box, in /var/lib/libvirt/neo-firmware.`;
const gone = (what: string) =>
	`The original on neo-host no longer has this machine's TPM state. ${
		what === "delete"
			? "If you delete this copy, the TPM state is gone for good; a disk encrypted with it then needs its recovery key."
			: restored("its TPM state is", "the one")
	}`;

const typeName = async () => {
	await userEvent.setup().type(screen.getByRole("textbox"), DEBIAN.name);
};
const button = (name: string) => screen.getByRole("button", { name });
const blocked = (name: string) =>
	button(name).getAttribute("aria-disabled") === "true" ||
	(button(name) as HTMLButtonElement).disabled;

beforeEach(() => {
	mocks.multi = true;
	mocks.originals.mockReset().mockResolvedValue([original()]);
	mocks.onlyOnCopy
		.mockReset()
		.mockResolvedValue({ kinds: ["tpm"], unsure: [] });
	mocks.remove.mockReset().mockResolvedValue({ ok: true });
	mocks.power.mockReset().mockResolvedValue({ ok: true });
	mocks.get.mockReset().mockResolvedValue(detailOf(copy));
});

describe.each([
	["deleting the machine", () => deleteDialog(), "delete"],
	["restoring over it", () => restoreOver(), "restore over"],
])("%s", (_, open, what) => {
	it("says when the copy holds the only TPM state", async () => {
		open();
		await screen.findByText(/no longer has this machine's TPM state/);
		expect(document.body.textContent).toContain(gone(what));
		expect(mocks.onlyOnCopy).toHaveBeenCalledWith({ uuid: DEBIAN.id });
	});

	it("says that a move is still open instead of reading the empty answer as safe", async () => {
		mocks.originals.mockResolvedValue([original({ state: "moving" })]);
		open();
		expect(
			await screen.findByText("A move of this machine is still open"),
		).toBeTruthy();
		expect(mocks.onlyOnCopy).not.toHaveBeenCalled();
	});

	it("says in other words that the original is being deleted", async () => {
		mocks.originals.mockResolvedValue([original({ state: "deleting" })]);
		open();
		expect(
			await screen.findByText("The original of this machine is being deleted"),
		).toBeTruthy();
		expect(screen.queryByText(/A move of this machine/)).toBeNull();
	});

	it("says nothing when the original has its state", async () => {
		mocks.onlyOnCopy.mockResolvedValue({ kinds: [] });
		open();
		await vi.waitFor(() => expect(mocks.onlyOnCopy).toHaveBeenCalled());
		await vi.waitFor(() =>
			expect(screen.queryByText(/TPM state on neo-host…/)).toBeNull(),
		);
		expect(document.body.textContent).not.toContain("gone for good");
	});

	it("says that it could not look, when it could not, and asks for the name", async () => {
		mocks.onlyOnCopy.mockRejectedValue(new Error("box away"));
		open();
		await screen.findByText(/neod could not look whether the original/);
		expect(document.body.textContent).toContain(
			`neod could not look whether the original on neo-host still has this machine's TPM state. Type its name only if you want to ${what} it anyway.`,
		);
	});

	it("says so too when the originals cannot be read, instead of staying silent", async () => {
		mocks.originals.mockRejectedValue(new Error("no answer"));
		open();
		await screen.findByText(/neod could not look whether this machine holds/);
		expect(document.body.textContent).toContain(
			`neod could not look whether this machine holds the only copy of its TPM state. Type its name only if you want to ${what} it anyway.`,
		);
	});

	it("does not say that the original lacks it where neod cannot tell", async () => {
		mocks.onlyOnCopy.mockResolvedValue({ kinds: ["tpm"], unsure: ["tpm"] });
		open();
		await screen.findByText(
			/neod cannot tell whether the original on neo-host still has this machine's TPM state\./,
		);
		expect(document.body.textContent).not.toContain("no longer has");
	});

	it("says apart what the original has lost and what neod cannot tell", async () => {
		mocks.onlyOnCopy.mockResolvedValue({
			kinds: ["tpm", "nvram"],
			unsure: ["nvram"],
		});
		open();
		await screen.findByText(/no longer has/);
		expect(document.body.textContent).toContain(
			"The original on neo-host no longer has this machine's TPM state. neod cannot tell whether the original on neo-host still has this machine's UEFI variables. If you",
		);
	});

	it("names the UEFI variables when only those are on the copy", async () => {
		mocks.onlyOnCopy.mockResolvedValue({ kinds: ["nvram"], unsure: [] });
		open();
		await screen.findByText(/no longer has this machine's UEFI variables/);
		expect(document.body.textContent).toContain(
			`The original on neo-host no longer has this machine's UEFI variables. ${
				what === "delete"
					? "If you delete this copy, they are gone for good, with its boot entries and any Secure Boot keys of its own."
					: restored("its UEFI variables are", "the ones")
			}`,
		);
	});

	it("names both when both are on the copy only", async () => {
		mocks.onlyOnCopy.mockResolvedValue({ kinds: ["tpm", "nvram"], unsure: [] });
		open();
		await screen.findByText(/TPM state and UEFI variables/);
		expect(document.body.textContent).toContain(
			`The original on neo-host no longer has this machine's TPM state and UEFI variables. ${
				what === "delete"
					? "If you delete this copy, both are gone for good; a disk encrypted with the TPM state then needs its recovery key."
					: restored("its TPM state and UEFI variables are", "the ones")
			}`,
		);
	});
});

describe("a machine without a TPM", () => {
	it("is told of its UEFI variables, not of a TPM", async () => {
		mocks.originals.mockResolvedValue([original({ state: "moving" })]);
		restoreOver({ tpm: false });
		await screen.findByText("A move of this machine is still open");
		expect(document.body.textContent).toContain("only UEFI variables");
		expect(document.body.textContent).not.toContain("only TPM state");
	});

	it("is told nothing when it has no UEFI either, and does not wait", async () => {
		mocks.originals.mockReturnValue(never());
		deleteDialog({ tpm: false, firmware: "bios" });
		await typeName();
		expect(blocked("Delete machine")).toBe(false);
		expect(screen.queryByText(/only copy|still open|TPM state on/)).toBeNull();
	});
});

it("a restore that leaves the UEFI and TPM state alone says nothing about losing it", async () => {
	restoreOver({}, false);
	await new Promise((r) => setTimeout(r, 20));
	expect(mocks.onlyOnCopy).not.toHaveBeenCalled();
	expect(document.body.textContent).not.toContain("gone for good");
});

describe("the delete button waits for the answer", () => {
	it.each([
		["the originals are read", () => mocks.originals.mockReturnValue(never())],
		["the copy is looked at", () => mocks.onlyOnCopy.mockReturnValue(never())],
	])("while %s", async (_what, hold) => {
		hold();
		deleteDialog();
		await typeName();
		expect(blocked("Delete machine")).toBe(true);
		expect(document.body.textContent).toContain(LOOKING);
		await userEvent.setup().click(button("Delete machine"));
		expect(mocks.remove).not.toHaveBeenCalled();
	});

	it("also the one that shuts a running machine down first", async () => {
		mocks.onlyOnCopy.mockReturnValue(never());
		deleteDialog({ state: "running" });
		await typeName();
		expect(blocked("Shut down and delete")).toBe(true);
		await userEvent.setup().click(button("Shut down and delete"));
		expect(mocks.power).not.toHaveBeenCalled();
	});

	it.each([
		[
			"read the originals",
			() => mocks.originals.mockRejectedValue(new Error()),
		],
		["look at the copy", () => mocks.onlyOnCopy.mockRejectedValue(new Error())],
	])("and works after it could not %s", async (_what, fail) => {
		fail();
		deleteDialog();
		await screen.findByText(/neod could not look/);
		await typeName();
		expect(blocked("Delete machine")).toBe(false);
	});

	it("not at all with one box and a machine that was never moved, and nothing is asked", async () => {
		mocks.multi = false;
		deleteDialog({ box: "local" });
		await typeName();
		expect(blocked("Delete machine")).toBe(false);
		expect(mocks.originals).not.toHaveBeenCalled();
		expect(mocks.onlyOnCopy).not.toHaveBeenCalled();
	});

	it("warns of a moved machine where the boxes may not be read (the server says that it has an original)", async () => {
		mocks.multi = false;
		mocks.originals.mockResolvedValue([
			original({ fromBox: BOX, toBox: "local" }),
		]);
		deleteDialog({ box: "local", keptOriginal: true });
		await screen.findByText(/no longer has this machine's TPM state/);
		expect(document.body.textContent).toContain(
			"The original of this machine is kept on the other box, and deleting the machine does not delete it. Without this machine it is the only copy.",
		);
	});
});

describe("the restore's confirm step", () => {
	const sheet = async () => {
		const user = userEvent.setup();
		show(
			<RestoreSheet
				item={item({
					kind: "machine",
					name: DEBIAN.name,
					group: "machines",
				})}
				onClose={() => {}}
			/>,
		);
		await user.click(button("Next"));
		await user.click(button("Next"));
		await user.click(button("Over the machine"));
		await user.click(button("Next"));
		await user.click(button("Next"));
		await typeName();
	};
	const RESTORE = `Restore over ${DEBIAN.name}`;

	it("waits while the copy is looked at", async () => {
		mocks.onlyOnCopy.mockReturnValue(never());
		await sheet();
		expect(blocked(RESTORE)).toBe(true);
		expect(document.body.textContent).toContain(LOOKING);
	});

	it("goes on once neod has looked, or could not", async () => {
		mocks.onlyOnCopy.mockRejectedValue(new Error("box away"));
		await sheet();
		await screen.findByText(/neod could not look/);
		expect(blocked(RESTORE)).toBe(false);
	});
});

describe("a restore as a new machine", () => {
	const VM = item({ kind: "machine", name: DEBIAN.name, group: "machines" });
	const NEW = `${DEBIAN.name}-restored`;
	const SECOND = { id: BOX, name: "neo-host-2" };
	const open = () => show(<RestoreSheet item={VM} onClose={() => {}} />);
	/** Clicks through to the last step. */
	const toConfirm = async () => {
		const user = userEvent.setup();
		for (let i = 0; i < 4; i++) await user.click(button("Next"));
		return user;
	};
	const sent = () => mocks.restore.mock.calls[0]?.[0]?.where;

	beforeEach(() => {
		mocks.restore.mockReset().mockResolvedValue({ jobId: "job-1" });
		mocks.job = null;
		mocks.added = [SECOND];
		return () => {
			mocks.job = null;
			mocks.added = [];
		};
	});

	it("sends the box it shows, also when the owner did not touch the field", async () => {
		open();
		await screen.findAllByRole("button", { name: "Next" });
		await vi.waitFor(() => expect(mocks.get).toHaveBeenCalled());
		const user = await toConfirm();
		await screen.findByText("neo-host-2");
		await user.click(button("Restore as new machine"));
		expect(sent()).toMatchObject({ vm: "new", box: BOX });
	});

	it("shows and sends this server when the machine cannot be read", async () => {
		mocks.get.mockRejectedValue(new Error("box away"));
		open();
		const user = await toConfirm();
		await screen.findByText("This server");
		await user.click(button("Restore as new machine"));
		expect(sent()).toMatchObject({ vm: "new", box: "local" });
	});

	it.each([
		["the other box", BOX, `The machine ${NEW} is ready on neo-host-2.`],
		["this server", "local", `The machine ${NEW} is ready on this server.`],
	])("says that it was made on %s", async (_what, box, said) => {
		open();
		const user = await toConfirm();
		mocks.job = { state: "succeeded", steps: [], result: { box } };
		await user.click(button("Restore as new machine"));
		await vi.waitFor(() => expect(document.body.textContent).toContain(said));
	});

	it("has Files' list of volumes read again also where the restore failed", async () => {
		const client = new QueryClient();
		client.setQueryData(volumePlacesKey, []);
		show(<RestoreSheet item={VM} onClose={() => {}} />, client);
		const user = await toConfirm();
		mocks.job = { state: "failed", steps: [], message: "No room" };
		await user.click(button("Restore as new machine"));
		await vi.waitFor(() =>
			expect(client.getQueryState(volumePlacesKey)?.isInvalidated).toBe(true),
		);
	});

	it("names no box with one server only", async () => {
		mocks.added = [];
		mocks.get.mockResolvedValue(detailOf({ ...copy, box: "local" }));
		open();
		const user = await toConfirm();
		mocks.job = { state: "succeeded", steps: [], result: { box: "local" } };
		await user.click(button("Restore as new machine"));
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				`The machine ${NEW} is ready.`,
			),
		);
	});
});
