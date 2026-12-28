import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { item } from "../test-fixtures";
import { OldDisks } from "./OldDisks";

const api = vi.hoisted(() => ({
	backups: {
		oldDisks: { query: vi.fn() },
		removeOldDisk: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a70";
const MACHINE = item({ id: `vm-${UUID}`, kind: "machine", name: "win11" });
const DISK = {
	box: "box-00000b02",
	pool: "neo-vms",
	volume: "win11-disk0.qcow2",
	machine: "win11",
	machineUuid: UUID,
	why: "another machine still uses it",
	since: 1,
	capacityBytes: 1,
};

function view(ui: React.ReactElement) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
});

describe("the old disks of a machine", () => {
	it("shows nothing when there are none, and nothing for an item that is not a machine", async () => {
		api.backups.oldDisks.query.mockResolvedValue([]);
		const { container } = view(<OldDisks item={MACHINE} />);
		await waitFor(() => expect(api.backups.oldDisks.query).toHaveBeenCalled());
		expect(container.textContent).toBe("");
		api.backups.oldDisks.query.mockClear();
		view(<OldDisks item={item({ id: "stack-s1", name: "immich" })} />);
		expect(api.backups.oldDisks.query).not.toHaveBeenCalled();
	});

	it("says of a disk a move left that it stays until it is removed, and how large it is", async () => {
		api.backups.oldDisks.query.mockResolvedValue([
			{
				...DISK,
				manual: true,
				why: "the disk vda was moved to Films",
				capacityBytes: 3 * 2 ** 30,
			},
		]);
		view(<OldDisks item={MACHINE} />);
		const row = (await screen.findByText("win11-disk0.qcow2")).closest("li");
		expect(row?.textContent).toMatch(/up to 3(\.0)? GiB/);
		expect(row?.textContent).toContain(
			"is kept until you remove it: the disk vda was moved to Films.",
		);
	});

	it("lists a disk with the reason, asks before it removes, and removes on the second click", async () => {
		api.backups.oldDisks.query.mockResolvedValue([DISK]);
		api.backups.removeOldDisk.mutate.mockResolvedValue(undefined);
		view(<OldDisks item={MACHINE} />);
		expect(await screen.findByText("win11-disk0.qcow2")).toBeTruthy();
		expect(screen.getByText(/another machine still uses it/)).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: /Remove…/ }));
		// the first click only asks: nothing is removed yet, and it can be called off
		expect(api.backups.removeOldDisk.mutate).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Keep it" }));
		expect(screen.queryByRole("button", { name: "Remove it" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: /Remove…/ }));
		await userEvent.click(screen.getByRole("button", { name: "Remove it" }));
		await waitFor(() =>
			expect(api.backups.removeOldDisk.mutate).toHaveBeenCalledWith({
				box: "box-00000b02",
				pool: "neo-vms",
				volume: "win11-disk0.qcow2",
			}),
		);
	});

	it("says why a removal was refused", async () => {
		api.backups.oldDisks.query.mockResolvedValue([DISK]);
		api.backups.removeOldDisk.mutate.mockRejectedValue(
			new Error("child still uses this disk"),
		);
		view(<OldDisks item={MACHINE} />);
		await screen.findByText("win11-disk0.qcow2");
		await userEvent.click(screen.getByRole("button", { name: /Remove…/ }));
		await userEvent.click(screen.getByRole("button", { name: "Remove it" }));
		expect(await screen.findByRole("alert")).toBeTruthy();
	});
});
