import type { MoveSettlePlan } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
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
	choices: [
		{
			id: "define-original",
			label: "Settle this move",
			will: "mv-1 is on no box that neod can look at, and its definition and every disk of the original are on box 1. Settling defines it there again from the saved definition, and forgets the move. It is not started. Nothing is deleted.",
		},
	],
	warning: null,
	seen: "0123456789abcdef",
	refused: null,
	away: [],
	...over,
});

const serverError = (neoCode: string, message: string) =>
	new TRPCClientError(message, {
		result: { error: { message, code: -32000, data: { neoCode } } },
	} as never);
const GONE = serverError(
	"NOT_FOUND",
	"That move is not there any more, and no two boxes define this machine",
);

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
		// the settle is bound to the plan on the screen: its choice and its digest go with it
		expect(mocks.settle).toHaveBeenCalledWith(
			expect.objectContaining({
				uuid: UUID,
				choice: "define-original",
				seen: "0123456789abcdef",
				opId: expect.any(String),
			}),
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
				choices: [],
				refused:
					"mv-1 is on no box that answers: box 2 is gone, and box 1 has no machine of that name. Nothing is done",
			}),
		);
		show();
		expect(await screen.findByText(/on no box that answers/)).toBeTruthy();
		const button = screen.getByRole("button", { name: "Settle this move" });
		expect((button as HTMLButtonElement).disabled).toBe(true);
	});

	it("a machine on two boxes offers one button per box, each with what it does, and sends the one chosen", async () => {
		const user = userEvent.setup();
		mocks.plan.mockResolvedValue(
			plan({
				facts: [
					"box 1: mv-1 is defined here (stopped).",
					"box 2: mv-1 is defined here (running: it runs here).",
				],
				choices: [
					{
						id: "keep:local",
						label: "Keep the one on box 1",
						will: "mv-1 stays on box 1. On box 2, neod shuts mv-1 down the normal way first and then removes its definition.",
					},
					{
						id: "keep:box-0000000a",
						label: "Keep the one on box 2",
						will: "mv-1 stays on box 2 and goes on running there. On box 1, neod removes its definition.",
					},
				],
			}),
		);
		mocks.settle.mockResolvedValue({ message: "kept on box 2" });
		show();
		expect(await screen.findByText("mv-1 is on two boxes")).toBeTruthy();
		const group = screen.getByRole("group", { name: "Which one to keep" });
		expect(
			[...group.querySelectorAll("button")].map((b) => b.textContent),
		).toEqual(["Keep the one on box 1", "Keep the one on box 2"]);
		expect(screen.getByText(/it runs here/)).toBeTruthy();
		expect(screen.getByText(/shuts mv-1 down the normal way/)).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Settle this move" }),
		).toBeNull();
		await user.click(
			screen.getByRole("button", { name: "Keep the one on box 2" }),
		);
		expect(mocks.settle).toHaveBeenCalledWith(
			expect.objectContaining({
				uuid: UUID,
				choice: "keep:box-0000000a",
				seen: "0123456789abcdef",
			}),
		);
		expect(await screen.findByText("kept on box 2")).toBeTruthy();
	});

	it("two ways for one machine are not told as two boxes", async () => {
		mocks.plan.mockResolvedValue(
			plan({
				choices: [
					{
						id: "define-original",
						label: "Define it on box 1",
						will: "Settling defines it there again.",
					},
					{
						id: "forget",
						label: "Forget the move",
						will: "For a machine you deleted on purpose.",
					},
				],
			}),
		);
		show();
		const group = await screen.findByRole("group", { name: "What to do" });
		expect(
			[...group.querySelectorAll("button")].map((b) => b.textContent),
		).toEqual(["Define it on box 1", "Forget the move"]);
		expect(screen.getByText("Settle the move of mv-1")).toBeTruthy();
		expect(screen.queryByText(/on two boxes/)).toBeNull();
	});

	it("a plan that changed since it was read is refused, and the dialog reads the plan again", async () => {
		const user = userEvent.setup();
		mocks.plan.mockResolvedValue(plan());
		mocks.settle.mockRejectedValue(
			new Error("What neod sees on the boxes changed since you looked"),
		);
		show();
		await screen.findByText(/box 1: mv-1 is not defined here/);
		await user.click(screen.getByRole("button", { name: "Settle this move" }));
		expect(await screen.findByText(/changed since you looked/)).toBeTruthy();
		await waitFor(() => expect(mocks.plan).toHaveBeenCalledTimes(2));
	});

	it("a box that is offline can be called gone for good, and the plan is read again with it", async () => {
		const user = userEvent.setup();
		mocks.plan.mockResolvedValueOnce(
			plan({
				choices: [],
				refused: "box 2 does not answer. neod cannot tell what is there",
				away: [{ box: "box-2" as never, label: "box 2", canBeLost: true }],
			}),
		);
		mocks.plan.mockResolvedValueOnce(
			plan({
				facts: ["box 2 is treated as gone for good."],
				away: [],
				warning:
					"neod cannot look at box 2. If box 2 is only unreachable, mv-1 may still be running there.",
			}),
		);
		show();
		await screen.findByText(/box 2 does not answer/);
		// what the owner risks is said before the box is ticked
		expect(
			screen.getByText(
				/if it comes back, mv-1 is on both boxes, neod starts neither/,
			),
		).toBeTruthy();
		expect(screen.getByText(/mv-1 may still run there/)).toBeTruthy();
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
		expect(screen.getByText("What you risk")).toBeTruthy();
		expect(screen.getByText(/neod cannot look at box 2/)).toBeTruthy();
		// the box stays ticked after the plan has no box away any more, so it can be unticked
		expect(
			(
				screen.getByRole("checkbox", {
					name: /box 2 is gone for good/,
				}) as HTMLInputElement
			).checked,
		).toBe(true);
		// ticked, its line says only what it is: the risk stands above the choice
		expect(
			screen.getByText("It is offline now, and neod cannot see it."),
		).toBeTruthy();
		expect(screen.queryByText(/mv-1 may still run there/)).toBeNull();
		mocks.settle.mockResolvedValue({ message: "done" });
		await user.click(screen.getByRole("button", { name: "Settle this move" }));
		expect(mocks.settle).toHaveBeenCalledWith(
			expect.objectContaining({ uuid: UUID, lost: "box-2" }),
		);
	});

	it("says that a move which ended while the dialog was open is over, not that it failed", async () => {
		const user = userEvent.setup();
		mocks.plan.mockResolvedValueOnce(plan());
		mocks.plan.mockRejectedValue(GONE);
		mocks.settle.mockRejectedValue(GONE);
		const onClose = show();
		await screen.findByText(/box 1: mv-1 is not defined here/);
		await user.click(screen.getByRole("button", { name: "Settle this move" }));
		expect(await screen.findByText("This move is already over")).toBeTruthy();
		expect(screen.getByText("There is nothing left to settle.")).toBeTruthy();
		expect(screen.queryByText("The move was not settled")).toBeNull();
		expect(screen.queryByText("neod could not look at the move")).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Settle this move" }),
		).toBeNull();
		expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
		await user.click(
			screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement,
		);
		expect(onClose).toHaveBeenCalled();
	});

	it("clears the tick when the box that was called gone is back, and shows the plan again", async () => {
		const user = userEvent.setup();
		mocks.plan.mockImplementation(async (input: { lost?: string }) => {
			if (input.lost)
				throw serverError(
					"CONFLICT",
					"box 2 is online, so it is not treated as gone",
				);
			return plan({
				choices: [],
				refused: "box 2 does not answer. neod cannot tell what is there",
				away: [{ box: "box-2" as never, label: "box 2", canBeLost: true }],
			});
		});
		show();
		await screen.findByText(/box 2 does not answer\./);
		await user.click(
			screen.getByRole("checkbox", { name: /box 2 is gone for good/ }),
		);
		expect(
			await screen.findByText("box 2 is online, so it is not treated as gone"),
		).toBeTruthy();
		expect(
			(
				(await screen.findByRole("checkbox", {
					name: /box 2 is gone for good/,
				})) as HTMLInputElement
			).checked,
		).toBe(false);
		expect(screen.queryByText("neod could not look at the move")).toBeNull();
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
