import type { MoveSettlePlan } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { moveUuidOf, SettleMoveDialog } from "./SettleMoveDialog";

// "Settle this move" on Home: what neod sees on each box, what settling does, the box that is gone for good, the password, the result.

const mocks = vi.hoisted(() => ({ plan: vi.fn(), settle: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			moveSettlePlan: { query: mocks.plan },
			moveSettle: { mutate: mocks.settle },
		},
	},
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

const UUID = "11111111-2222-4333-8444-555555555555";

const plan = (over: Partial<MoveSettlePlan> = {}): MoveSettlePlan => ({
	name: "mv-1",
	facts: [
		"box 1: mv-1 is not defined here. Disks of the original: mv-1-disk0.qcow2 (all there).",
		"box 2: mv-1 is not defined here. Disks of the copy: mv-1-disk0.qcow2 (all there).",
	],
	will: "mv-1 is on no box, and its definition and every disk of the original are on box 1. Settling defines it there again from the saved definition, and forgets the move. It is not started. Nothing is deleted.",
	refused: null,
	away: [],
	...over,
});

function show(onClose = vi.fn()) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const wrap = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	render(<SettleMoveDialog uuid={UUID} onClose={onClose} />, {
		wrapper: wrap,
	});
	return onClose;
}

beforeEach(() => {
	mocks.plan.mockReset();
	mocks.settle.mockReset();
});

describe("SettleMoveDialog", () => {
	it("the uuid of a move is the end of its item id", () => {
		expect(moveUuidOf(`machine-move:${UUID}`)).toBe(UUID);
	});

	it("shows what neod sees and what settling does, then settles and says what was done", async () => {
		const user = userEvent.setup();
		mocks.plan.mockResolvedValue(plan());
		mocks.settle.mockResolvedValue({ message: "mv-1 is defined on box 1." });
		show();
		expect(
			await screen.findByText(/box 2: mv-1 is not defined here/),
		).toBeTruthy();
		expect(screen.getByText(/Nothing is deleted/)).toBeTruthy();
		expect(mocks.plan).toHaveBeenCalledWith({ uuid: UUID });
		await user.click(screen.getByRole("button", { name: "Settle this move" }));
		expect(mocks.settle).toHaveBeenCalledWith(
			expect.objectContaining({ uuid: UUID, opId: expect.any(String) }),
		);
		expect(await screen.findByText("mv-1 is defined on box 1.")).toBeTruthy();
		// the footer has Close now instead of Cancel and Settle this move
		expect(
			screen.queryByRole("button", { name: "Settle this move" }),
		).toBeNull();
	});

	it("a move that cannot be settled says why and offers no button that does it", async () => {
		mocks.plan.mockResolvedValue(
			plan({
				will: null,
				refused:
					"mv-1 is defined on both box 1 and box 2. neod does not choose between them: delete the one you do not want in Machines (on its box), then settle again",
			}),
		);
		show();
		expect(
			await screen.findByText(/defined on both box 1 and box 2/),
		).toBeTruthy();
		const button = screen.getByRole("button", { name: "Settle this move" });
		expect((button as HTMLButtonElement).disabled).toBe(true);
	});

	it("a box that is offline can be called gone for good, and the plan is read again with it", async () => {
		const user = userEvent.setup();
		mocks.plan.mockResolvedValueOnce(
			plan({
				will: null,
				refused: "box 2 does not answer. neod cannot tell what is there",
				away: [{ box: "box-2" as never, label: "box 2", canBeLost: true }],
			}),
		);
		mocks.plan.mockResolvedValueOnce(
			plan({ facts: ["box 2 is treated as gone for good."], away: [] }),
		);
		show();
		await screen.findByText(/box 2 does not answer/);
		await user.click(
			screen.getByRole("checkbox", { name: /box 2 is gone for good/ }),
		);
		await waitFor(() =>
			expect(mocks.plan).toHaveBeenLastCalledWith({
				uuid: UUID,
				lost: "box-2",
			}),
		);
		expect(await screen.findByText(/treated as gone for good/)).toBeTruthy();
		// the box stays ticked after the plan has no box away any more, so it can be unticked
		expect(
			(
				screen.getByRole("checkbox", {
					name: /box 2 is gone for good/,
				}) as HTMLInputElement
			).checked,
		).toBe(true);
		mocks.settle.mockResolvedValue({ message: "done" });
		await user.click(screen.getByRole("button", { name: "Settle this move" }));
		expect(mocks.settle).toHaveBeenCalledWith(
			expect.objectContaining({ uuid: UUID, lost: "box-2" }),
		);
	});

	it("an error of the settling stays on the dialog", async () => {
		const user = userEvent.setup();
		mocks.plan.mockResolvedValue(plan());
		mocks.settle.mockRejectedValue(
			new Error("Something else is working on it"),
		);
		show();
		await screen.findByText(/box 1: mv-1 is not defined here/);
		await user.click(screen.getByRole("button", { name: "Settle this move" }));
		expect(
			await screen.findByText(/Something else is working on it/),
		).toBeTruthy();
		expect(screen.getByText("The move was not settled")).toBeTruthy();
	});
});
