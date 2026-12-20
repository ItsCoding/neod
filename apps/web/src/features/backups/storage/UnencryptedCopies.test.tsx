import type { UnencryptedCopy } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { UnencryptedCopies } from "./UnencryptedCopies";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	backups: {
		unencrypted: { list: { query: vi.fn() }, delete: { mutate: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const copy = (over: Partial<UnencryptedCopy> = {}): UnencryptedCopy => ({
	kind: "vm-backup",
	id: "abcdefghijkl",
	title: "win11-desktop, backup of 2026-11-04 02:30 UTC",
	where: "nas/neo-backups/vms/win11-desktop-3f2c1f7e/20261104-023000",
	at: Date.UTC(2026, 10, 4, 2, 41),
	bytes: 5 * 1e9,
	...over,
});

function renderIt() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<UnencryptedCopies timeZone="UTC" />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
});

describe("unencrypted copies", () => {
	it("shows nothing when there are none", async () => {
		api.backups.unencrypted.list.query.mockResolvedValue([]);
		renderIt();
		await waitFor(() =>
			expect(api.backups.unencrypted.list.query).toHaveBeenCalled(),
		);
		expect(
			screen.queryByRole("region", { name: "Unencrypted copies" }),
		).toBeNull();
	});

	it("lists the copies with the NAS snapshot note, and deletes one only after the owner confirms", async () => {
		api.backups.unencrypted.list.query.mockResolvedValue([
			copy(),
			copy({
				kind: "export",
				id: "haos-vda-20261030-1432.vmdk",
				title: "haos-vda-20261030-1432.vmdk",
				where: "nas/images",
				bytes: 123,
			}),
		]);
		api.backups.unencrypted.delete.mutate.mockResolvedValue({ jobId: null });
		const user = userEvent.setup();
		renderIt();
		const section = await screen.findByRole("region", {
			name: "Unencrypted copies",
		});
		expect(within(section).getByText(/snapshots and recycle bin/)).toBeTruthy();
		expect(
			within(section).getByText("haos-vda-20261030-1432.vmdk"),
		).toBeTruthy();
		await user.click(
			within(section).getAllByRole("button", {
				name: /Delete/,
			})[0] as HTMLElement,
		);
		// nothing is deleted before the confirmation
		expect(api.backups.unencrypted.delete.mutate).not.toHaveBeenCalled();
		expect(
			await screen.findByText(/recycle bin of the NAS may still hold a copy/),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Delete copy" }));
		await waitFor(() =>
			expect(api.backups.unencrypted.delete.mutate).toHaveBeenCalledTimes(1),
		);
		expect(
			api.backups.unencrypted.delete.mutate.mock.calls[0]?.[0],
		).toMatchObject({
			confirm: true,
		});
	});
});
