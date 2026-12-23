import type { OriginalView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { initialDraft } from "@/features/backups/restore/model";
import { ConfirmStep } from "@/features/backups/restore/steps/ConfirmStep";
import type { RestoreContext } from "@/features/backups/restore/types";
import { item, point } from "@/features/backups/test-fixtures";
import { DeleteDialog } from "@/features/machines/detail/DeleteDialog";
import { DEBIAN, detailOf, machine } from "@/features/machines/test-fixtures";

/** Before the copy of a moved machine is deleted or restored over: the only TPM state it may hold. */

const mocks = vi.hoisted(() => ({ originals: vi.fn(), onlyOnCopy: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			originals: { query: mocks.originals },
			originalOnlyOnCopy: { query: mocks.onlyOnCopy },
		},
	},
}));
vi.mock("@/features/machines/useMachineBoxes", () => ({
	useMachineBoxes: () => ({
		multi: true,
		boxes: [],
		byId: new Map([["local", { name: "neo-host" }]]),
	}),
}));

const BOX = "box-00000b02";
const copy = machine({ ...DEBIAN, box: BOX, state: "stopped" });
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

const show = (dialog: ReactNode) =>
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ToastProvider>{dialog}</ToastProvider>
		</QueryClientProvider>,
	);
const deleteDialog = () =>
	show(
		<DeleteDialog
			machine={detailOf(copy)}
			onClose={() => {}}
			onDeleted={() => {}}
		/>,
	);
const restoreOver = () => {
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
			draft={{ ...initialDraft(vm), vm: "over" }}
			update={() => {}}
			ctx={ctx}
		/>,
	);
};

const gone = (what: string) =>
	`The original on neo-host no longer has this machine's TPM state. If you ${what} this copy, the TPM state is gone for good; a disk encrypted with it then needs its recovery key.`;

beforeEach(() => {
	mocks.originals.mockReset().mockResolvedValue([original()]);
	mocks.onlyOnCopy.mockReset().mockResolvedValue({ kinds: ["tpm"] });
});

describe.each([
	["deleting the machine", deleteDialog, "delete"],
	["restoring over it", restoreOver, "restore over"],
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

	it("says nothing when the original has its state", async () => {
		mocks.onlyOnCopy.mockResolvedValue({ kinds: [] });
		open();
		await vi.waitFor(() => expect(mocks.onlyOnCopy).toHaveBeenCalled());
		await vi.waitFor(() =>
			expect(screen.queryByText(/TPM state on neo-host…/)).toBeNull(),
		);
		expect(document.body.textContent).not.toContain("gone for good");
	});

	it("says that it could not look, when it could not", async () => {
		mocks.onlyOnCopy.mockRejectedValue(new Error("box away"));
		open();
		expect(
			await screen.findByText(/neod could not look whether the original/),
		).toBeTruthy();
	});
});
